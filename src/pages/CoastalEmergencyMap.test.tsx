// @vitest-environment jsdom
//
// P130-02 + P130-04 + P130-01 tests for `<CoastalEmergencyMap />`:
//   - P130-02: Idempotency-Key (no X-), rotation on cancel, AbortController,
//     honest status after cancel, double-trigger guard.
//   - P130-04: shows delivered/failed device push counts separately, never
//     calls FCM tokens "supervisores", surfaces partial delivery and no-ACK notice.
//   - P130-01: two-step confirmation, dry-run simulation toggle (`simulation: true`
//     with honest banner), and supervisor role gate on real alerts.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import { CoastalEmergencyMap } from './CoastalEmergencyMap';

const H = vi.hoisted(() => ({
  userRole: 'supervisor',
  isAdmin: false,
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
  useFirebase: () => ({
    user: { uid: 'u-coast-1' },
    isAdmin: H.isAdmin,
    userRole: H.userRole,
  }),
}));

vi.mock('../lib/apiAuth', () => ({
  apiAuthHeader: vi.fn(async () => 'Bearer test-token'),
}));

vi.mock('../utils/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const fetchMock = vi.fn();

function triggerAndConfirm() {
  fireEvent.click(screen.getByTestId('coastal-tsunami-trigger-btn'));
  fireEvent.click(screen.getByTestId('coastal-tsunami-confirm-btn'));
}

beforeEach(() => {
  H.userRole = 'supervisor';
  H.isAdmin = false;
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
    triggerAndConfirm();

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
    triggerAndConfirm();
    await waitFor(() => expect(screen.getByTestId('coastal-tsunami-retry')).toBeInTheDocument());

    fireEvent.click(screen.getByText('Cancelar Alerta'));
    triggerAndConfirm();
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
    triggerAndConfirm();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    fireEvent.click(screen.getByText('Cancelar Alerta'));
    expect(capturedSignal?.aborted).toBe(true);

    const statusBox = screen.getByTestId('coastal-tsunami-status');
    expect(statusBox.textContent).toMatch(/si el envío ya había salido, la brigada igual recibió el aviso/i);
    expect(statusBox.textContent).not.toMatch(/Notificaciones push entregadas/i);

    await act(async () => {
      resolveFetch({ ok: true, json: async () => ({ notified: 4 }) });
    });
    expect(screen.getByTestId('coastal-tsunami-status').textContent).not.toMatch(/Notificaciones push entregadas/i);
    expect(screen.getByTestId('coastal-tsunami-status').textContent).toMatch(/Cancelada en esta pantalla/i);
  });

  it('preserves notifiedCount and displays "Aviso ya enviado" when cancelled after a confirmed send', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ delivered: true, notified: 5, failed: 0 }),
    });

    render(<CoastalEmergencyMap />);
    triggerAndConfirm();

    await waitFor(() => {
      expect(screen.getByTestId('coastal-tsunami-status').textContent).toContain('5 dispositivos');
    });

    fireEvent.click(screen.getByText('Cancelar Alerta'));

    const statusBox = screen.getByTestId('coastal-tsunami-status');
    expect(statusBox.textContent).toContain('Aviso ya enviado');
    expect(statusBox.textContent).toContain('5 dispositivos');
    expect(statusBox.textContent).not.toMatch(/Cancelada en esta pantalla/i);
  });

  it('guards against double triggers while a request is already in flight', async () => {
    fetchMock.mockImplementationOnce(() => new Promise(() => {}));

    render(<CoastalEmergencyMap />);
    fireEvent.click(screen.getByTestId('coastal-tsunami-trigger-btn'));
    const confirmBtn = screen.getByTestId('coastal-tsunami-confirm-btn') as HTMLButtonElement;
    act(() => {
      confirmBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      confirmBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 60));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('<CoastalEmergencyMap /> — P130-04 FCM tokens vs devices, partial failures & no-ACK honesty', () => {
  it('{ delivered: true, notified: 3, failed: 2 } renders partial state showing both counts and human fallback (not full success)', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true, delivered: true, notified: 3, failed: 2 }),
    });

    render(<CoastalEmergencyMap />);
    triggerAndConfirm();

    await waitFor(() => {
      expect(
        screen.getByTestId('coastal-tsunami-status').getAttribute('data-notify-status'),
      ).toBe('partial');
    });
    const statusBox = screen.getByTestId('coastal-tsunami-status');
    expect(statusBox.textContent).toContain('3 push entregados');
    expect(statusBox.textContent).toContain('2 fallidos');
    expect(statusBox.textContent).not.toMatch(/Brigada notificada/i);
    expect(statusBox.textContent).not.toMatch(/supervisores/i);
    expect(statusBox.textContent).toMatch(/acuse de lectura humano/i);
  });

  it('{ delivered: true, notified: 2, failed: 0 } renders sent state with device count and no-ACK disclaimer', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true, delivered: true, notified: 2, failed: 0 }),
    });

    render(<CoastalEmergencyMap />);
    triggerAndConfirm();

    await waitFor(() => {
      expect(
        screen.getByTestId('coastal-tsunami-status').getAttribute('data-notify-status'),
      ).toBe('sent');
    });
    const statusBox = screen.getByTestId('coastal-tsunami-status');
    expect(statusBox.textContent).toContain('2 dispositivos');
    expect(statusBox.textContent).not.toMatch(/supervisores/i);
    expect(statusBox.textContent).toMatch(/acuse de lectura humano/i);
  });

  it('{ delivered: false, notified: 0, failed: 4 } renders alert error with emergency phone fallback', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true, delivered: false, notified: 0, failed: 4 }),
    });

    render(<CoastalEmergencyMap />);
    triggerAndConfirm();

    await waitFor(() => {
      expect(
        screen.getByTestId('coastal-tsunami-status').getAttribute('data-notify-status'),
      ).toBe('error');
    });
    const statusBox = screen.getByTestId('coastal-tsunami-status');
    expect(statusBox.getAttribute('role')).toBe('alert');
    expect(statusBox.textContent).toContain('4 envíos fallidos');
    expect(statusBox.textContent).toContain('137');
  });

  it('handles omitted failed field gracefully (defaults to 0 without crashing)', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ notified: 2 }),
    });

    render(<CoastalEmergencyMap />);
    triggerAndConfirm();

    await waitFor(() => {
      expect(
        screen.getByTestId('coastal-tsunami-status').getAttribute('data-notify-status'),
      ).toBe('sent');
    });
    const statusBox = screen.getByTestId('coastal-tsunami-status');
    expect(statusBox.textContent).toContain('2 dispositivos');
  });
});

describe('<CoastalEmergencyMap /> — P130-01 two-step confirmation, dry-run simulation & role gate', () => {
  it('first click opens confirmation panel and does NOT fire fetch until confirmed', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true, delivered: true, notified: 2, failed: 0 }),
    });

    render(<CoastalEmergencyMap />);
    fireEvent.click(screen.getByTestId('coastal-tsunami-trigger-btn'));

    expect(screen.getByTestId('coastal-tsunami-confirm-panel')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('coastal-tsunami-confirm-btn'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body.emergencyType).toBe('tsunami');
    expect(body.simulation).toBeUndefined();
  });

  it('simulation toggle sends simulation:true and renders honest drill banner (no push sent)', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        ok: true,
        simulated: true,
        delivered: false,
        notified: 0,
        failed: 0,
        message: 'simulacro — no se envió ningún push',
      }),
    });

    render(<CoastalEmergencyMap />);
    fireEvent.click(screen.getByTestId('coastal-tsunami-simulation-toggle'));
    triggerAndConfirm();

    await waitFor(() => {
      expect(
        screen.getByTestId('coastal-tsunami-status').getAttribute('data-notify-status'),
      ).toBe('simulated');
    });
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body.simulation).toBe(true);

    const statusBox = screen.getByTestId('coastal-tsunami-status');
    expect(statusBox.textContent).toMatch(/Simulacro/i);
    expect(statusBox.textContent).toMatch(/ningún push/i);
    expect(statusBox.textContent).not.toMatch(/dispositivos/i);
  });

  it('disables real alert trigger for non-supervisor role while allowing simulation mode', () => {
    H.userRole = 'worker';
    H.isAdmin = false;

    render(<CoastalEmergencyMap />);
    const triggerBtn = screen.getByTestId('coastal-tsunami-trigger-btn') as HTMLButtonElement;
    expect(triggerBtn.disabled).toBe(true);

    // Enabling simulation mode lets a worker run a dry-run drill without push fan-out.
    fireEvent.click(screen.getByTestId('coastal-tsunami-simulation-toggle'));
    expect((screen.getByTestId('coastal-tsunami-trigger-btn') as HTMLButtonElement).disabled).toBe(false);
  });

  it('surfaces 403 forbidden from server as role="alert" error', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({ error: 'forbidden' }),
    });

    render(<CoastalEmergencyMap />);
    triggerAndConfirm();

    await waitFor(() => {
      expect(
        screen.getByTestId('coastal-tsunami-status').getAttribute('data-notify-status'),
      ).toBe('error');
    });
    const statusBox = screen.getByTestId('coastal-tsunami-status');
    expect(statusBox.getAttribute('role')).toBe('alert');
    expect(statusBox.textContent).toMatch(/rol de supervisor/i);
  });
});

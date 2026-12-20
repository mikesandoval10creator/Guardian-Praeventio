// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
//
// Sprint 50 E.8 P1 H4 + Audit-P20 (ticket 439aa66d-73fe-81a2-a79c-cf2c0c4441bc)
// Driving report persistence, idempotency, live GPS, toast i18n, and offline/guard tests.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act, cleanup } from '@testing-library/react';
import { Driving } from './Driving';

const mocks = vi.hoisted(() => ({
  selectedProject: {
    id: 'proj-test-1',
    phone: '+56912345678',
    coordinates: { lat: -33.45, lng: -70.66 },
  } as {
    id: string;
    phone?: string;
    coordinates?: { lat: number; lng: number };
  } | null,
  user: { uid: 'user-test-uid' } as { uid: string } | null,
  lastLocation: { lat: -33.5, lng: -70.7 } as { lat: number; lng: number } | null,
  showToast: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | string[] | Record<string, unknown>) =>
      typeof fallback === 'string'
        ? fallback
        : Array.isArray(fallback)
          ? fallback.join(' ')
          : key,
  }),
}));

vi.mock('../contexts/AppModeContext', () => ({
  useAppMode: () => ({ mode: 'driving' }),
}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: mocks.selectedProject }),
}));

const speedStub = {
  speedMs: 25,
  speedKmh: 90,
  gpsAccuracyM: 5,
  timestampMs: Date.now(),
  isStale: false,
};
vi.mock('../services/driving/speedTrigger', () => ({
  useSpeedMonitor: () => speedStub,
}));

vi.mock('../hooks/useGeolocationTracking', () => ({
  useGeolocationTracking: () => ({
    isTracking: mocks.lastLocation !== null,
    lastLocation: mocks.lastLocation,
  }),
}));

vi.mock('../hooks/useDriving', () => ({
  useBrakeTelemetry: () => undefined,
}));

vi.mock('../hooks/useToast', () => ({
  useToast: () => ({ toasts: [], show: mocks.showToast, dismiss: vi.fn() }),
}));

vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => ({ user: mocks.user }),
}));

vi.mock('../lib/apiAuth', () => ({
  apiAuthHeaders: vi.fn().mockResolvedValue({ Authorization: 'Bearer test-token' }),
  apiAuthHeader: vi.fn().mockResolvedValue('Bearer test-token'),
}));

vi.mock('@react-google-maps/api', () => ({
  GoogleMap: ({ children }: { children?: React.ReactNode }) => <div data-testid="google-map">{children}</div>,
  useJsApiLoader: () => ({ isLoaded: true }),
  Marker: () => <div data-testid="google-marker" />,
}));

vi.mock('../components/maps/mapConfig', () => ({
  getMapLoaderConfig: () => ({ apiKey: 'test-key' }),
}));

vi.mock('../services/external/index.js', () => ({
  eonetAdapter: {
    fetchEvents: vi.fn().mockResolvedValue([]),
  },
  bboxFromCenter: vi.fn().mockReturnValue({ minLat: 0, maxLat: 0, minLng: 0, maxLng: 0 }),
}));

vi.mock('../utils/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

const fetchSpy = vi.fn();

function mockReportResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => {
  fetchSpy.mockReset();
  mocks.showToast.mockReset();
  mocks.selectedProject = {
    id: 'proj-test-1',
    phone: '+56912345678',
    coordinates: { lat: -33.45, lng: -70.66 },
  };
  mocks.user = { uid: 'user-test-uid' };
  mocks.lastLocation = { lat: -33.5, lng: -70.7 };
  // Default: every /api/sprint-k/* call succeeds
  fetchSpy.mockImplementation(async (url: string) => {
    if (typeof url === 'string' && url.includes('eonet')) {
      return mockReportResponse([]);
    }
    return mockReportResponse({ ok: true });
  });
  vi.stubGlobal('fetch', fetchSpy);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('<Driving /> (Vida-XX + Audit-P20 report persistence)', () => {
  it('renders the three report buttons with testids', () => {
    render(<Driving />);
    expect(screen.getByTestId('driving-report-near-miss')).toBeInTheDocument();
    expect(screen.getByTestId('driving-report-incident')).toBeInTheDocument();
    expect(screen.getByTestId('driving-report-arrived')).toBeInTheDocument();
  });

  it('"Reportar near-miss" POSTs with Idempotency-Key matching incidentId, live GPS location, and i18n persisted toast (not severity)', async () => {
    render(<Driving />);
    const btn = screen.getByTestId('driving-report-near-miss');
    await act(async () => {
      fireEvent.click(btn);
    });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    const call = fetchSpy.mock.calls.find(
      ([u]) => typeof u === 'string' && u.includes('/incident-flow/report'),
    );
    expect(call).toBeDefined();
    const [url, init] = call!;
    expect(url).toBe('/api/sprint-k/proj-test-1/incident-flow/report');
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(init.headers.Authorization).toBe('Bearer test-token');
    expect(typeof init.headers['Idempotency-Key']).toBe('string');
    expect(init.headers['Idempotency-Key'].length).toBeGreaterThan(0);

    const body = JSON.parse(init.body);
    expect(body.incidentId).toBe(init.headers['Idempotency-Key']);
    expect(body.severity).toBe('low');
    expect(body.description).toMatch(/near-miss/i);
    // Uses live GPS lastLocation (-33.5, -70.7), NOT static project center (-33.45, -70.66).
    expect(body.location).toBe('-33.50000,-70.70000');
    expect(body.occurredAtIso).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // Toast must use the i18n key without passing `severity` ('low') as fallback.
    expect(mocks.showToast).toHaveBeenCalledWith('driving.toast.report_persisted', 'success');
    expect(mocks.showToast).not.toHaveBeenCalledWith('low', 'success');
  });

  it('omits location honestly (undefined) when GPS has no fix instead of sending static project center', async () => {
    mocks.lastLocation = null;
    render(<Driving />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('driving-report-near-miss'));
    });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    const call = fetchSpy.mock.calls.find(
      ([u]) => typeof u === 'string' && u.includes('/incident-flow/report'),
    );
    expect(call).toBeDefined();
    const body = JSON.parse(call![1].body);
    expect(body.location).toBeUndefined();
  });

  it('"Reportar incidente" POSTs with severity=medium and matching Idempotency-Key', async () => {
    render(<Driving />);
    const btn = screen.getByTestId('driving-report-incident');
    await act(async () => {
      fireEvent.click(btn);
    });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    const call = fetchSpy.mock.calls.find(
      ([u]) => typeof u === 'string' && u.includes('/incident-flow/report'),
    );
    expect(call).toBeDefined();
    const body = JSON.parse(call![1].body);
    expect(body.severity).toBe('medium');
    expect(body.incidentId).toBe(call![1].headers['Idempotency-Key']);
    expect(body.description).toMatch(/incidente/i);
  });

  it('fails loudly without fetch or false success when navigator.onLine is false', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    render(<Driving />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('driving-report-near-miss'));
    });

    const reportCalls = fetchSpy.mock.calls.filter(
      ([u]) => typeof u === 'string' && u.includes('/incident-flow/report'),
    );
    expect(reportCalls).toHaveLength(0);
    expect(mocks.showToast).toHaveBeenCalledWith('driving.toast.report_failed', 'error');
    expect(mocks.showToast).not.toHaveBeenCalledWith(expect.anything(), 'success');
  });

  it('disables report buttons with explanatory title when selectedProject or user is missing', () => {
    mocks.selectedProject = null;
    const { rerender } = render(<Driving />);

    const nearMiss = screen.getByTestId('driving-report-near-miss');
    const incident = screen.getByTestId('driving-report-incident');
    expect(nearMiss).toBeDisabled();
    expect(incident).toBeDisabled();
    expect(nearMiss.getAttribute('title')).toMatch(/proyecto|sesión/i);

    mocks.selectedProject = {
      id: 'proj-test-1',
      coordinates: { lat: -33.45, lng: -70.66 },
    };
    mocks.user = null;
    rerender(<Driving />);
    expect(screen.getByTestId('driving-report-near-miss')).toBeDisabled();
    expect(screen.getByTestId('driving-report-incident')).toBeDisabled();
  });

  it('"Llegué a destino" does NOT POST (no canonical arrival endpoint exists)', async () => {
    render(<Driving />);
    const btn = screen.getByTestId('driving-report-arrived');
    await act(async () => {
      fireEvent.click(btn);
    });
    // Wait a tick for any (incorrectly-fired) fetch
    await new Promise((r) => setTimeout(r, 50));
    const reportCalls = fetchSpy.mock.calls.filter(
      ([u]) => typeof u === 'string' && u.includes('/incident-flow/report'),
    );
    expect(reportCalls).toHaveLength(0);
  });

  it('disables both reporting buttons while a fetch is in flight', async () => {
    // Make the fetch hang so we can assert the disabled state.
    let resolveReport!: (r: Response) => void;
    const slowReport = new Promise<Response>((res) => { resolveReport = res; });
    fetchSpy.mockImplementation(async (url: string) => {
      if (typeof url === 'string' && url.includes('/incident-flow/report')) {
        return slowReport;
      }
      if (typeof url === 'string' && url.includes('eonet')) {
        return mockReportResponse([]);
      }
      return mockReportResponse({});
    });

    render(<Driving />);
    const nearMissBtn = screen.getByTestId('driving-report-near-miss');
    const incidentBtn = screen.getByTestId('driving-report-incident');

    await act(async () => {
      fireEvent.click(nearMissBtn);
    });

    await waitFor(() => {
      expect(nearMissBtn).toBeDisabled();
      expect(incidentBtn).toBeDisabled();
    });

    // Cleanup: resolve the pending report
    resolveReport(mockReportResponse({ ok: true }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  });
});

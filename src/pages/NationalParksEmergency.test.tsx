// @vitest-environment jsdom
//
// P146-01 & P146-02 regression tests for `<NationalParksEmergency />`:
//   1. First render shows permanent DEMO banner (`role="status"`), does NOT
//      start in an active incident ("Zona Cero", "Acceso Restringido", "Parque Cerrado"),
//      and keeps safety orientation visible.
//   2. Toggling simulated scenarios updates preview cleanly without official
//      CONAF status or fake authority notification copy.
//   3. Forecast request includes `projectId` and uses `selectedProject.coordinates`.
//   4. Backend 400/500 surfaces a visible `role="alert"` banner instead of failing silently.
//   5. Missing weather data (`temp: null`) renders "Sin dato" rather than "Normal".

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  selectedProject: {
    id: 'proj-patagonia',
    name: 'Faena Patagonia',
    coordinates: { lat: -45.57, lng: -72.07 },
  } as {
    id: string;
    name: string;
    coordinates?: { lat: number; lng: number };
  } | null,
}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: mocks.selectedProject }),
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

vi.mock('../services/orchestratorService', () => ({
  fetchWeatherData: vi.fn(async () => ({ temp: 12, condition: 'cloudy', windSpeed: 18 })),
}));

vi.mock('../services/environment/chileClimatology', () => ({
  getClimatologyForecast: vi.fn(() => [
    { date: '2026-12-21', tempMinC: 6, tempMaxC: 14, windKmh: 20, precipMm: 0, condition: 'cloudy' },
    { date: '2026-12-22', tempMinC: 5, tempMaxC: 13, windKmh: 25, precipMm: 2, condition: 'cloudy' },
    { date: '2026-12-23', tempMinC: 7, tempMaxC: 15, windKmh: 15, precipMm: 0, condition: 'sunny' },
  ]),
}));

vi.mock('../lib/apiAuth', () => ({
  apiAuthHeader: vi.fn(async () => null),
}));

vi.mock('../utils/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { NationalParksEmergency } from './NationalParksEmergency';
import { fetchWeatherData } from '../services/orchestratorService';
import { apiAuthHeader } from '../lib/apiAuth';

const originalFetch = globalThis.fetch;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.selectedProject = {
    id: 'proj-patagonia',
    name: 'Faena Patagonia',
    coordinates: { lat: -45.57, lng: -72.07 },
  };
  vi.mocked(fetchWeatherData).mockResolvedValue({ temp: 12, condition: 'cloudy', windSpeed: 18 } as any);
  vi.mocked(apiAuthHeader).mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe('<NationalParksEmergency /> — P146-01 DEMO disclosure & neutral initial state', () => {
  it('renders permanent DEMO banner and neutral initial state (no Zona Cero, no Acceso Restringido)', () => {
    render(<NationalParksEmergency />);

    const banner = screen.getByTestId('national-parks-demo-banner');
    expect(banner.getAttribute('role')).toBe('status');
    expect(banner.textContent).toMatch(/MODO DEMOSTRACIÓN/i);
    expect(banner.textContent).toMatch(/sin conexión con CONAF/i);

    const badge = screen.getByTestId('national-parks-status-badge');
    expect(badge.textContent).toMatch(/Sin estado seleccionado/i);
    expect(badge.textContent).not.toMatch(/Acceso Restringido/i);
    expect(badge.textContent).not.toMatch(/Parque Cerrado/i);

    expect(screen.getByTestId('national-parks-neutral-map')).toBeInTheDocument();
    expect(screen.queryByTestId('national-parks-simulated-marker')).toBeNull();
    expect(screen.queryByTestId('national-parks-simulated-impact')).toBeNull();
    expect(screen.queryByText(/Zona Cero/i)).toBeNull();

    // Safety guidance remains visible on initial render.
    const guide = screen.getByTestId('national-parks-safety-guide');
    expect(guide.textContent).toMatch(/Contención inmediata/i);
    expect(guide.textContent).toMatch(/Evacuación inmediata/i);
    expect(guide.textContent).not.toMatch(/Notificar a CONAF/i);
  });

  it('activates simulated scenario toggles cleanly without claiming official CONAF state or notifications', () => {
    render(<NationalParksEmergency />);

    fireEvent.click(screen.getByTestId('national-parks-incident-spill'));
    expect(screen.getByTestId('national-parks-simulated-marker')).toBeInTheDocument();
    expect(screen.getByTestId('national-parks-simulated-impact')).toBeInTheDocument();
    expect(screen.queryByText(/Notificar a CONAF/i)).toBeNull();

    fireEvent.click(screen.getByTestId('national-parks-status-restricted'));
    expect(screen.getByTestId('national-parks-status-badge').textContent).toMatch(
      /Escenario simulado: Restringido/i,
    );

    fireEvent.click(screen.getByTestId('national-parks-incident-fire'));
    const guide = screen.getByTestId('national-parks-safety-guide');
    expect(guide.textContent).toMatch(/Evacuación inmediata/i);
    expect(guide.textContent).toMatch(/cortafuegos/i);
  });
});

describe('<NationalParksEmergency /> — P146-02 projectId forecast, error visibility & honest missing data', () => {
  it('envía projectId en /api/environment/forecast y usa las coordenadas del proyecto', async () => {
    vi.mocked(apiAuthHeader).mockResolvedValue('Bearer tok-test');
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        forecast: [
          { date: '2026-12-25', tempMinC: 4, tempMaxC: 14, windKmh: 22, precipMm: 0, condition: 'sunny' },
          { date: '2026-12-26', tempMinC: 3, tempMaxC: 12, windKmh: 30, precipMm: 1, condition: 'cloudy' },
        ],
      }),
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    render(<NationalParksEmergency />);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/environment/forecast?days=3&projectId=proj-patagonia',
        expect.objectContaining({ headers: { Authorization: 'Bearer tok-test' } }),
      );
    });
    expect(fetchWeatherData).toHaveBeenCalledWith(-45.57, -72.07);
    await waitFor(() => {
      expect(screen.getByTestId('forecast-source-badge').textContent).toMatch(/OpenWeather/i);
    });
    expect(screen.queryByTestId('national-parks-forecast-error')).toBeNull();
  });

  it('muestra banner visible role="alert" cuando el endpoint de forecast responde 400/500', async () => {
    vi.mocked(apiAuthHeader).mockResolvedValue('Bearer tok-test');
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: 'project_id_required', forecast: [] }),
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    render(<NationalParksEmergency />);

    const alert = await screen.findByTestId('national-parks-forecast-error');
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toMatch(/climatología/i);
    expect(screen.getByTestId('forecast-source-badge').textContent).toMatch(/Climatología/i);
  });

  it('no pinta "Normal" cuando fetchWeatherData devuelve temp: null (muestra "Sin dato")', async () => {
    vi.mocked(fetchWeatherData).mockResolvedValue({
      temp: null,
      condition: 'Sin datos',
      windSpeed: undefined,
    } as any);

    render(<NationalParksEmergency />);

    await waitFor(() => {
      expect(fetchWeatherData).toHaveBeenCalled();
    });

    const todayCard = screen.getByTestId('forecast-card-0');
    expect(todayCard.textContent).toMatch(/Sin dato/i);
    expect(todayCard.textContent).not.toMatch(/Normal/i);
  });

  it('sin proyecto activo sigue funcionando: pide el pronóstico con las coordenadas del parque', async () => {
    // P146-02 (Daniel, 2026-12-24): un parque es un LUGAR, no un proyecto.
    // Un usuario con sesión y sin proyecto debe seguir viendo el pronóstico.
    mocks.selectedProject = null;
    vi.mocked(apiAuthHeader).mockResolvedValue('Bearer tok-test');
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        forecast: [
          { date: '2026-12-25', tempMinC: 4, tempMaxC: 14, windKmh: 22, precipMm: 0, condition: 'sunny' },
          { date: '2026-12-26', tempMinC: 3, tempMaxC: 12, windKmh: 30, precipMm: 1, condition: 'cloudy' },
        ],
      }),
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    render(<NationalParksEmergency />);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/environment/forecast?days=3&lat=-51&lng=-73',
        expect.objectContaining({ headers: { Authorization: 'Bearer tok-test' } }),
      );
    });
    expect(screen.queryByTestId('national-parks-forecast-error')).toBeNull();
    await waitFor(() => {
      expect(screen.getByTestId('forecast-source-badge').textContent).toMatch(/OpenWeather/i);
    });
  });
});

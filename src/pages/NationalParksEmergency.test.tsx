// @vitest-environment jsdom
//
// P146-01 regression tests for `<NationalParksEmergency />`:
//   1. First render shows permanent DEMO banner (`role="status"`), does NOT
//      start in an active incident ("Zona Cero", "Acceso Restringido", "Parque Cerrado"),
//      and keeps safety orientation visible.
//   2. Toggling simulated scenarios updates preview cleanly without official
//      CONAF status or fake authority notification copy.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { NationalParksEmergency } from './NationalParksEmergency';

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

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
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

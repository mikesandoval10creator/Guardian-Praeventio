// @vitest-environment jsdom
//
// P1 [Operaciones] — Calendar climate-aware scheduling tests
// (ticket 438aa66d-73fe-81a8-b1b8-d239fc04215b).
//
// Verifies:
//   (a) Calendar grid renders (`calendar-page`); today's event enters
//       ClimatePlanAdjustment while events from other days/months do NOT.
//   (b) Case-insensitive rain matching: WMO 'Lluvia ligera' triggers non-proceed
//       (suspend) decision in ClimatePlanAdjustment; 'Despejado' stays proceed.
//   (c) Midnight hour '00:30' parses to 0 (not 8) and remains present in
//       `climate-task-<id>`.
//   (d) Missing project coordinates pass `coordinates: undefined` to
//       `loadProjectWeather` without crashing, and `weatherData: null` does not
//       mount `ClimatePlanAdjustment`.

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { addMonths, format } from 'date-fns';

type MockEvent = {
  id: string;
  title: string;
  description: string;
  date: string;
  time: string;
  location: string;
  type: 'Inspección' | 'Capacitación' | 'Auditoría' | 'Reunión';
  projectId: string;
};

const mocks = vi.hoisted(() => ({
  selectedProject: {
    id: 'proj-cal-1',
    name: 'Faena Sur',
    coordinates: { lat: -33.4489, lng: -70.6693 },
  } as {
    id: string;
    name: string;
    coordinates?: { lat: number; lng: number };
  } | null,
  events: [] as MockEvent[],
  loadProjectWeather: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: string | { defaultValue?: string }) => {
      if (typeof opts === 'string') return opts;
      if (opts && typeof opts === 'object' && typeof opts.defaultValue === 'string') {
        return opts.defaultValue;
      }
      return key;
    },
    i18n: { language: 'es-CL', resolvedLanguage: 'es-CL' },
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

vi.mock('../hooks/useFirestoreCollection', () => ({
  useFirestoreCollection: () => ({ data: mocks.events, loading: false }),
}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: mocks.selectedProject }),
}));

vi.mock('../contexts/SubscriptionContext', () => ({
  useSubscription: () => ({ totalWorkers: 10, plan: 'oro' }),
}));

vi.mock('../services/projectWeatherClient', () => ({
  loadProjectWeather: (...args: unknown[]) => mocks.loadProjectWeather(...args),
}));

vi.mock('../components/calendar/AddEventModal', () => ({
  AddEventModal: () => null,
}));

vi.mock('../components/calendar/EventDetailsModal', () => ({
  EventDetailsModal: () => null,
}));

vi.mock('../components/external-events/ExternalEventsPanel', () => ({
  ExternalEventsPanel: () => null,
}));

vi.mock('../utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { Calendar, parseScheduledHour } from './Calendar';

function makeEvent(overrides: Partial<MockEvent> & { id: string }): MockEvent {
  return {
    title: 'Inspección Excavación',
    description: 'Revisión de taludes',
    date: format(new Date(), 'yyyy-MM-dd'),
    time: '09:00',
    location: 'Sector A',
    type: 'Inspección',
    projectId: 'proj-cal-1',
    ...overrides,
  };
}

describe('parseScheduledHour', () => {
  it('preserves midnight 00:xx as 0 instead of coercing to 8', () => {
    expect(parseScheduledHour('00:30')).toBe(0);
    expect(parseScheduledHour('00:00')).toBe(0);
    expect(parseScheduledHour('09:15')).toBe(9);
    expect(parseScheduledHour('23:45')).toBe(23);
  });

  it('defaults to 8 when time is missing or invalid', () => {
    expect(parseScheduledHour(undefined)).toBe(8);
    expect(parseScheduledHour('')).toBe(8);
    expect(parseScheduledHour('invalid')).toBe(8);
    expect(parseScheduledHour('25:00')).toBe(8);
  });
});

describe('Calendar — P08 climate, today-only scope, midnight 00:xx, and missing coords', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.selectedProject = {
      id: 'proj-cal-1',
      name: 'Faena Sur',
      coordinates: { lat: -33.4489, lng: -70.6693 },
    };
    mocks.events = [];
    mocks.loadProjectWeather.mockResolvedValue({
      current: {
        temp: 18,
        humidity: 80,
        windSpeed: 10,
        condition: 'Lluvia ligera',
        uv: 2,
      },
      forecast: [],
      source: undefined,
      available: false,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('(a) renders calendar-page, includes today event in ClimatePlanAdjustment, and excludes events from other days/months', async () => {
    const todayStr = format(new Date(), 'yyyy-MM-dd');
    const nextMonthStr = format(addMonths(new Date(), 1), 'yyyy-MM-dd');

    mocks.events = [
      makeEvent({ id: 'ev-today', title: 'Inspección Hoy', date: todayStr }),
      makeEvent({ id: 'ev-next-month', title: 'Inspección Próximo Mes', date: nextMonthStr }),
    ];

    render(<Calendar />);

    expect(screen.getByTestId('calendar-page')).toBeTruthy();
    expect(screen.getAllByText('Inspección Hoy').length).toBeGreaterThanOrEqual(1);

    await waitFor(() => {
      expect(screen.getByTestId('climate-plan')).toBeTruthy();
    });

    expect(screen.getByTestId('climate-task-ev-today')).toBeTruthy();
    expect(screen.queryByTestId('climate-task-ev-next-month')).toBeNull();
    expect(screen.getByTestId('climate-counter-suspend').textContent).toContain('1');
  });

  it('(b) WMO capitalized "Lluvia ligera" triggers non-proceed in ClimatePlanAdjustment while "Despejado" stays proceed', async () => {
    const todayStr = format(new Date(), 'yyyy-MM-dd');
    mocks.events = [makeEvent({ id: 'ev-rain', date: todayStr, type: 'Inspección' })];

    const { unmount } = render(<Calendar />);

    await waitFor(() => {
      expect(screen.getByTestId('climate-task-ev-rain')).toBeTruthy();
    });
    expect(screen.getByTestId('climate-counter-suspend').textContent).toContain('1');
    expect(screen.getByTestId('climate-counter-proceed').textContent).toContain('0');

    unmount();

    // Now test with clear sky ('Despejado') → all tasks proceed.
    mocks.loadProjectWeather.mockResolvedValue({
      current: {
        temp: 20,
        humidity: 45,
        windSpeed: 10,
        condition: 'Despejado',
        uv: 3,
      },
      forecast: [],
      source: undefined,
      available: false,
    });

    render(<Calendar />);

    await waitFor(() => {
      expect(screen.getByTestId('climate-plan')).toBeTruthy();
    });
    expect(screen.getByTestId('climate-counter-proceed').textContent).toContain('1');
    expect(screen.getByTestId('climate-counter-suspend').textContent).toContain('0');
    expect(screen.queryByTestId('climate-task-ev-rain')).toBeNull();
  });

  it('(c) today event at 00:30 stays present in climate-task-<id> without coercing hour to 8', async () => {
    const todayStr = format(new Date(), 'yyyy-MM-dd');
    mocks.events = [
      makeEvent({
        id: 'ev-midnight',
        title: 'Turno Nocturno',
        date: todayStr,
        time: '00:30',
        type: 'Inspección',
      }),
    ];

    render(<Calendar />);

    await waitFor(() => {
      expect(screen.getByTestId('climate-task-ev-midnight')).toBeTruthy();
    });
  });

  it('(d) missing project coordinates passes coordinates: undefined without crash and null weatherData omits ClimatePlanAdjustment', async () => {
    const todayStr = format(new Date(), 'yyyy-MM-dd');
    mocks.selectedProject = {
      id: 'proj-no-coords',
      name: 'Faena Sin Coords',
      coordinates: undefined,
    };
    mocks.events = [makeEvent({ id: 'ev-no-weather', date: todayStr })];
    mocks.loadProjectWeather.mockResolvedValue({
      current: null,
      forecast: null,
      source: undefined,
      available: false,
    });

    render(<Calendar />);

    await waitFor(() => {
      expect(mocks.loadProjectWeather).toHaveBeenCalledWith({
        id: 'proj-no-coords',
        coordinates: undefined,
      });
    });

    expect(screen.getByTestId('calendar-page')).toBeTruthy();
    expect(screen.queryByTestId('climate-plan')).toBeNull();
  });
});

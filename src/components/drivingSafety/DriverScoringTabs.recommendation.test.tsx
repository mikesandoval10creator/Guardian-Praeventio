// @vitest-environment jsdom
// Regression test for [Debt][DrivingSafety] canAssignDriverToRoute:
// surfaces the real advisory recommendation in DriverScoringTabs without
// blocking operations.

import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import type { DrivingDriver, DrivingRoute } from '../../hooks/useDrivingSafety';

const mockRoutes: DrivingRoute[] = [
  {
    id: 'r-low',
    name: 'Ruta Plana',
    origin: 'A',
    destination: 'B',
    distanceKm: 20,
    hazards: [],
    recommendedMaxSpeedKmh: 80,
    criticality: 'low',
    weatherSensitive: false,
    activeAlert: null,
    alertHistory: [],
    createdAt: '2026-01-01T00:00:00Z',
    createdBy: 'u-1',
    updatedAt: '2026-01-01T00:00:00Z',
  },
  {
    id: 'r-extreme',
    name: 'Cuesta Alta Cordillera',
    origin: 'Base',
    destination: 'Mina',
    distanceKm: 150,
    hazards: ['cliff', 'rockfall', 'limited_visibility'],
    recommendedMaxSpeedKmh: 40,
    criticality: 'extreme',
    weatherSensitive: true,
    activeAlert: null,
    alertHistory: [],
    createdAt: '2026-01-01T00:00:00Z',
    createdBy: 'u-1',
    updatedAt: '2026-01-01T00:00:00Z',
  },
];

const mockDrivers: DrivingDriver[] = [
  {
    workerUid: 'drv-excellent',
    licenseClass: 'A4',
    licenseExpiresAt: '2099-01-01',
    yearsExperience: 10,
    incidents12m: 0,
    speedingEvents30d: 0,
    fatigueScore: 0,
    hoursThisWeek: 20,
    lastJourneyAt: null,
    updatedAt: '2026-01-01T00:00:00Z',
  },
  {
    workerUid: 'drv-fair',
    licenseClass: 'A4',
    licenseExpiresAt: '2099-01-01',
    yearsExperience: 2,
    incidents12m: 1,
    speedingEvents30d: 3,
    fatigueScore: 40,
    hoursThisWeek: 30,
    lastJourneyAt: null,
    updatedAt: '2026-01-01T00:00:00Z',
  },
];

vi.mock('../../hooks/useDrivingSafety', () => ({
  useDrivingRoutes: () => ({ data: { routes: mockRoutes }, loading: false, error: null, refetch: vi.fn() }),
  useDrivingDrivers: () => ({ data: { drivers: mockDrivers }, loading: false, error: null, refetch: vi.fn() }),
  useDrivingRanking: () => ({ data: { ranking: [] }, loading: false, error: null, refetch: vi.fn() }),
  registerRoute: vi.fn(),
  flagRouteAlert: vi.fn(),
  recordJourney: vi.fn(),
}));

// DriverScoringTabs now reads the caller role to mirror the server-side gate
// (Audit-2026-08-31). The component renders without a FirebaseProvider here, so
// the hook is mocked; default = worker (no route management).
const firebaseMock = vi.hoisted(() => ({ isAdmin: false, userRole: 'worker' as string }));
vi.mock('../../contexts/FirebaseContext', () => ({
  useFirebase: () => firebaseMock,
}));

import { DriverScoringTabs } from './DriverScoringTabs';

afterEach(() => {
  cleanup();
});

describe('DriverScoringTabs canAssignDriverToRoute advisory recommendation', () => {
  it('surfaces real canAssignDriverToRoute reason per driver and updates when route changes without blocking', () => {
    render(<DriverScoringTabs projectId="p-1" tab="conductores" />);

    // Default first route is low risk -> both drivers recommended
    const lowRec = screen.getByTestId('driver-route-recommendation-drv-excellent');
    expect(lowRec.getAttribute('data-allowed')).toBe('true');
    expect(lowRec.textContent).toContain('Match adecuado conductor-ruta.');

    // Switch to extreme risk route -> excellent stays allowed, fair receives real warning reason
    fireEvent.change(screen.getByTestId('driver-route-recommendation-select'), {
      target: { value: 'r-extreme' },
    });

    const fairRec = screen.getByTestId('driver-route-recommendation-drv-fair');
    expect(fairRec.getAttribute('data-allowed')).toBe('false');
    expect(fairRec.textContent).toContain('requiere conductor excellent');

    // Advisory only — never disables the operational button
    const journeyBtn = screen.getByTestId('driving-safety-driver-journey-drv-fair') as HTMLButtonElement;
    expect(journeyBtn.disabled).toBe(false);
  });
});

describe('DriverScoringTabs route management visibility by role (Audit-2026-08-31)', () => {
  afterEach(() => {
    firebaseMock.isAdmin = false;
    firebaseMock.userRole = 'worker';
  });

  it('hides "Nueva ruta" for a worker but keeps the per-route flag button (reportar)', () => {
    render(<DriverScoringTabs projectId="p-1" tab="rutas" />);
    expect(screen.queryByTestId('driving-safety-new-route-button')).toBeNull();
    // Reporting a hazard stays available to every member.
    expect(screen.getByTestId('driving-safety-route-flag-r-extreme')).toBeTruthy();
  });

  it('shows "Nueva ruta" for a supervisor', () => {
    firebaseMock.userRole = 'supervisor';
    render(<DriverScoringTabs projectId="p-1" tab="rutas" />);
    expect(screen.getByTestId('driving-safety-new-route-button')).toBeTruthy();
  });

  it('shows "Nueva ruta" for an admin', () => {
    firebaseMock.isAdmin = true;
    render(<DriverScoringTabs projectId="p-1" tab="rutas" />);
    expect(screen.getByTestId('driving-safety-new-route-button')).toBeTruthy();
  });
});

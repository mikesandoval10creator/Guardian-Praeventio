// @vitest-environment jsdom
//
// Audit-P28 (ticket 439aa66d-73fe-81ec-ac5b-f11fbcb5b107):
// Verifies HazmatMap centers on real selectedProject coordinates (never
// hardcoded Santiago), omits plume/weather when coords are missing, allows
// relocating focus via map click, surfaces windUnavailable on rejection,
// resets on project switch, and wires triggerEmergency('gas', projectId).

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { EmergencyDeliveryStatus } from '../services/emergency/emergencyDeliveryOutbox';

const mocks = vi.hoisted(() => ({
  selectedProject: {
    id: 'proj-haz-1',
    name: 'Faena Concepción',
    coordinates: { lat: -36.8, lng: -73.0 },
  } as {
    id: string;
    name: string;
    coordinates?: { lat: number; lng: number };
  } | null,
  getCurrentWeather: vi.fn(),
  triggerEmergency: vi.fn(),
  emergencyDeliveryStatus: null as EmergencyDeliveryStatus | null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : key),
  }),
}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: mocks.selectedProject }),
}));
vi.mock('../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({ nodes: [] }),
}));

vi.mock('../contexts/EmergencyContext', () => ({
  useEmergency: () => ({
    triggerEmergency: mocks.triggerEmergency,
    emergencyDeliveryStatus: mocks.emergencyDeliveryStatus,
  }),
}));

vi.mock('../services/environmentBackend.client', () => ({
  getCurrentWeather: (...args: unknown[]) => mocks.getCurrentWeather(...args),
}));

vi.mock('../components/maps/mapConfig', () => ({
  getMapLoaderConfig: () => ({ id: 'test-map', googleMapsApiKey: '' }),
}));

vi.mock('@react-google-maps/api', () => ({
  useJsApiLoader: () => ({ isLoaded: true }),
  GoogleMap: ({
    children,
    onClick,
  }: {
    children?: React.ReactNode;
    onClick?: (ev: { latLng?: { lat: () => number; lng: () => number } }) => void;
  }) =>
    React.createElement(
      'div',
      {
        'data-testid': 'hazmat-google-map',
        onClick: () =>
          onClick?.({
            latLng: {
              lat: () => -36.85,
              lng: () => -73.05,
            },
          }),
      },
      children,
    ),
  Marker: () => React.createElement('div', { 'data-testid': 'hazmat-marker' }),
  Circle: () => React.createElement('div', { 'data-testid': 'hazmat-isolation-circle' }),
  Polygon: () => React.createElement('div', { 'data-testid': 'hazmat-plume-polygon' }),
}));

import { HazmatMap } from './HazmatMap';

describe('<HazmatMap /> — Audit-P28 real project coords, relocation, wind fallback & emergency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('google', {
      maps: { SymbolPath: { CIRCLE: 0 } },
    });
    mocks.selectedProject = {
      id: 'proj-haz-1',
      name: 'Faena Concepción',
      coordinates: { lat: -36.8, lng: -73.0 },
    };
    mocks.emergencyDeliveryStatus = null;
    mocks.triggerEmergency.mockResolvedValue(undefined);
    mocks.getCurrentWeather.mockResolvedValue({
      unavailable: false,
      windDirectionDeg: 210,
      windSpeedKmh: 22,
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('calls getCurrentWeather with selectedProject coordinates (NOT hardcoded Santiago)', async () => {
    render(<HazmatMap />);

    await waitFor(() => {
      expect(mocks.getCurrentWeather).toHaveBeenCalledWith({ lat: -36.8, lng: -73.0 });
    });
    expect(screen.getByTestId('hazmat-plume-polygon')).toBeInTheDocument();
    expect(screen.queryByTestId('hazmat-no-coords')).toBeNull();
  });

  it('shows role="alert" notice and skips getCurrentWeather / plume when project has no coordinates', async () => {
    mocks.selectedProject = {
      id: 'proj-no-coords',
      name: 'Faena Sin Coords',
    };

    render(<HazmatMap />);

    expect(screen.getByTestId('hazmat-no-coords')).toBeInTheDocument();
    expect(screen.getByTestId('hazmat-no-coords')).toHaveAttribute('role', 'alert');
    expect(screen.queryByTestId('hazmat-plume-polygon')).toBeNull();
    expect(screen.queryByTestId('hazmat-google-map')).toBeNull();

    await new Promise((r) => setTimeout(r, 20));
    expect(mocks.getCurrentWeather).not.toHaveBeenCalled();
  });

  it('relocates spill focus on map click and re-fetches weather for the new coordinates', async () => {
    render(<HazmatMap />);

    await waitFor(() => {
      expect(mocks.getCurrentWeather).toHaveBeenCalledWith({ lat: -36.8, lng: -73.0 });
    });

    fireEvent.click(screen.getByTestId('hazmat-google-map'));

    await waitFor(() => {
      expect(mocks.getCurrentWeather).toHaveBeenCalledWith({ lat: -36.85, lng: -73.05 });
    });
    expect(screen.getByTestId('hazmat-focus-coords').textContent).toContain('-36.8500');
  });

  it('surfaces windUnavailable status when getCurrentWeather rejects', async () => {
    mocks.getCurrentWeather.mockRejectedValueOnce(new Error('openweather_down'));

    render(<HazmatMap />);

    expect(await screen.findByTestId('hazmat-wind-unavailable')).toBeInTheDocument();
    expect(screen.getByTestId('hazmat-wind-unavailable').textContent).toMatch(
      /Viento no disponible/i,
    );
  });

  it('relocates focus and re-fetches weather when selectedProject changes', async () => {
    const { rerender } = render(<HazmatMap />);

    await waitFor(() => {
      expect(mocks.getCurrentWeather).toHaveBeenCalledWith({ lat: -36.8, lng: -73.0 });
    });

    mocks.selectedProject = {
      id: 'proj-haz-2',
      name: 'Faena Antofagasta',
      coordinates: { lat: -23.65, lng: -70.4 },
    };
    rerender(<HazmatMap />);

    await waitFor(() => {
      expect(mocks.getCurrentWeather).toHaveBeenCalledWith({ lat: -23.65, lng: -70.4 });
    });
    expect(screen.getByTestId('hazmat-focus-coords').textContent).toContain('-23.6500');
  });

  it('triggers gas emergency for selectedProject and blocks with alert when no project is selected', async () => {
    const { rerender } = render(<HazmatMap />);

    fireEvent.click(screen.getByTestId('hazmat-trigger-emergency'));
    await waitFor(() => {
      expect(mocks.triggerEmergency).toHaveBeenCalledWith('gas', 'proj-haz-1');
    });

    mocks.triggerEmergency.mockClear();
    mocks.selectedProject = null;
    rerender(<HazmatMap />);

    fireEvent.click(screen.getByTestId('hazmat-trigger-emergency'));
    expect(screen.getByTestId('hazmat-alarm-error')).toBeInTheDocument();
    expect(mocks.triggerEmergency).not.toHaveBeenCalled();
  });
});

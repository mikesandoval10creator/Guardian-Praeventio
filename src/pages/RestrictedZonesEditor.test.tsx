// @vitest-environment jsdom
//
// P100 regression tests for `<RestrictedZonesEditor />`:
//   - Renders cleanly without Google Maps `DrawingManager` (removed in Maps 3.65+).
//   - Captures vertices via GoogleMap `onClick` (`e.latLng.toJSON()`) and renders
//     controlled `<Polygon>` once >= 3 vertices exist.
//   - Preserves the audited `/api/zones/define` save contract (`perimeter` in
//     `[lng, lat]` order, idempotency key = zone.id), role-gated UI hint,
//     no-project state, and < 3 vertices validation.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import { RestrictedZonesEditor } from './RestrictedZonesEditor';
import { MAP_LIBRARIES } from '../components/maps/mapConfig';

const H = vi.hoisted(() => ({
  isLoaded: true,
  projectId: 'proj-1' as string | undefined,
  isAdmin: false,
  userRole: 'supervisor',
  uid: 'u-sup-1',
  listRestrictedZonesBySite: vi.fn(async (..._args: unknown[]) => ({ zones: [] })),
  defineRestrictedZone: vi.fn(async (..._args: unknown[]) => ({ ok: true })),
  lastMapClick: null as ((e: { latLng: { toJSON: () => { lat: number; lng: number } } }) => void) | null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_k: string, fallback?: string, opts?: Record<string, unknown>) => {
      if (typeof fallback !== 'string') return _k;
      if (!opts) return fallback;
      let out = fallback;
      for (const [k, v] of Object.entries(opts)) {
        out = out.replace(`{{${k}}}`, String(v));
      }
      return out;
    },
  }),
}));

vi.mock('@react-google-maps/api', () => ({
  useJsApiLoader: () => ({ isLoaded: H.isLoaded }),
  GoogleMap: ({
    children,
    onClick,
  }: {
    children?: React.ReactNode;
    onClick?: (e: { latLng: { toJSON: () => { lat: number; lng: number } } }) => void;
  }) => {
    H.lastMapClick = onClick ?? null;
    return <div data-testid="mock-google-map">{children}</div>;
  },
  Polygon: ({ paths }: { paths: Array<{ lat: number; lng: number }> }) => (
    <div data-testid="mock-polygon" data-count={paths.length} />
  ),
  Marker: ({ label }: { label?: string }) => (
    <div data-testid="mock-vertex-marker">{label}</div>
  ),
  // Deliberately throw if anything ever tries to mount removed DrawingManager.
  DrawingManager: () => {
    throw new Error('DrawingManager was removed in Google Maps JS API 3.65+');
  },
}));

vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => ({
    user: { uid: H.uid },
    isAdmin: H.isAdmin,
    userRole: H.userRole,
  }),
}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({
    selectedProject: H.projectId ? { id: H.projectId, name: 'Faena Norte' } : null,
  }),
}));

vi.mock('../hooks/useRestrictedZones', () => ({
  listRestrictedZonesBySite: (projectId: string) =>
    H.listRestrictedZonesBySite(projectId),
  defineRestrictedZone: (payload: unknown, key?: string) =>
    H.defineRestrictedZone(payload, key),
}));

vi.mock('../utils/randomId', () => ({
  randomId: () => 'fixed123',
}));

vi.mock('../utils/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

function clickMapAt(lat: number, lng: number) {
  expect(H.lastMapClick).not.toBeNull();
  // Wrap in act(): the handler is the component's own onClick closure (not a
  // RTL event), so React must flush the setDrawnPath update before asserting.
  act(() => {
    H.lastMapClick!({ latLng: { toJSON: () => ({ lat, lng }) } });
  });
}

beforeEach(() => {
  H.isLoaded = true;
  H.projectId = 'proj-1';
  H.isAdmin = false;
  H.userRole = 'supervisor';
  H.uid = 'u-sup-1';
  H.lastMapClick = null;
  H.listRestrictedZonesBySite.mockReset().mockResolvedValue({ zones: [] });
  H.defineRestrictedZone.mockReset().mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
});

describe('<RestrictedZonesEditor /> — P100 map click polygon drawer (no DrawingManager)', () => {
  it('removes "drawing" from MAP_LIBRARIES while preserving "geometry"', () => {
    expect(MAP_LIBRARIES).toEqual(['geometry']);
    expect(MAP_LIBRARIES).not.toContain('drawing');
  });

  it('renders without throwing and does not mount DrawingManager', () => {
    render(<RestrictedZonesEditor />);
    expect(screen.getByTestId('zoneEditor.page')).toBeInTheDocument();
    expect(screen.getByTestId('mock-google-map')).toBeInTheDocument();
  });

  it('shows no-project and role-gated states cleanly', () => {
    H.projectId = undefined;
    const { rerender } = render(<RestrictedZonesEditor />);
    expect(screen.getByTestId('zoneEditor.noProject')).toBeInTheDocument();

    H.projectId = 'proj-1';
    H.userRole = 'worker';
    rerender(<RestrictedZonesEditor />);
    expect(screen.getByTestId('zoneEditor.noRole')).toBeInTheDocument();
  });

  it('rejects saving with < 3 vertices (perimeter error, no POST)', async () => {
    render(<RestrictedZonesEditor />);
    fireEvent.change(screen.getByTestId('zoneEditor.name'), {
      target: { value: 'Zona Caliente A' },
    });

    // Click only 2 points — degenerate perimeter.
    clickMapAt(-33.45, -70.66);
    clickMapAt(-33.451, -70.661);

    fireEvent.click(screen.getByTestId('zoneEditor.save'));

    const feedback = await waitFor(() => screen.getByTestId('zoneEditor.feedback'));
    expect(feedback.textContent).toMatch(/mínimo 3 puntos/i);
    expect(H.defineRestrictedZone).not.toHaveBeenCalled();
  });

  it('3 map clicks + name + save POSTs the exact RestrictedZone payload to /api/zones/define', async () => {
    render(<RestrictedZonesEditor />);

    fireEvent.change(screen.getByTestId('zoneEditor.name'), {
      target: { value: 'Zona Izaje Grúa 1' },
    });

    clickMapAt(-33.45, -70.66);
    clickMapAt(-33.451, -70.661);
    clickMapAt(-33.452, -70.659);

    expect(screen.getAllByTestId('mock-vertex-marker')).toHaveLength(3);
    expect(screen.getByTestId('mock-polygon')).toHaveAttribute('data-count', '3');

    fireEvent.click(screen.getByTestId('zoneEditor.save'));

    await waitFor(() => expect(H.defineRestrictedZone).toHaveBeenCalledTimes(1));
    expect(H.defineRestrictedZone).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'proj-1',
        zone: expect.objectContaining({
          id: 'rz_fixed123',
          name: 'Zona Izaje Grúa 1',
          kind: 'hot',
          perimeter: [
            [-70.66, -33.45],
            [-70.661, -33.451],
            [-70.659, -33.452],
          ],
          // responsibleUid lives INSIDE `rules`, not at the zone level (that is
          // the shape the route /api/zones/define consumes — see main's test).
          rules: expect.objectContaining({ responsibleUid: 'u-sup-1' }),
        }),
      }),
      'rz_fixed123',
    );
  });

  it('supports undoing the last vertex and clearing all vertices', () => {
    render(<RestrictedZonesEditor />);
    clickMapAt(-33.45, -70.66);
    clickMapAt(-33.451, -70.661);
    clickMapAt(-33.452, -70.659);
    expect(screen.getAllByTestId('mock-vertex-marker')).toHaveLength(3);

    fireEvent.click(screen.getByTestId('zoneEditor.undo'));
    expect(screen.getAllByTestId('mock-vertex-marker')).toHaveLength(2);
    expect(screen.queryByTestId('mock-polygon')).toBeNull();

    fireEvent.click(screen.getByTestId('zoneEditor.clear'));
    expect(screen.queryAllByTestId('mock-vertex-marker')).toHaveLength(0);
  });
});

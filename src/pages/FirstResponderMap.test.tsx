// @vitest-environment jsdom
//
// Phase 5 "make real" + Audit-P26 (ticket 439aa66d-73fe-8146-a851-dab0562e0d16):
// Verifies FirstResponderMap coverage feed, dispatch plan, no Santiago/tel:131
// hardcoding, rose error alerts on write failure, and full reset on project switch.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

const feed = {
  responders: [
    { uid: 'r1', name: 'Ana Paramédico', roles: ['paramedic'], availability: 'on_duty' },
  ],
  coverageGaps: [
    { kind: 'rescue_specialist', severity: 'warning', detail: 'Sin rescatista en sitio' },
  ],
};

const plan = {
  incidentKind: 'medical_emergency',
  noEligibleResponder: false,
  recommendations: [],
  primary: {
    responderUid: 'r1',
    matchedRole: 'paramedic',
    distanceMeters: 120,
    estimatedArrivalSeconds: 90,
    matchScore: 88,
    available: true,
  },
  backups: [],
};

const h = vi.hoisted(() => ({
  selectedProject: {
    id: 'proj-1',
    name: 'Faena Norte',
    country: 'CL',
    coordinates: { lat: -33.4, lng: -70.6 },
  } as {
    id: string;
    name: string;
    country?: string;
    coordinates?: { lat: number; lng: number };
  } | null,
  fetchFirstResponderFeed: vi.fn(),
  buildFirstResponderDispatchPlan: vi.fn(),
  addDoc: vi.fn(),
}));

vi.mock('../hooks/useFirstResponderMap', () => ({
  fetchFirstResponderFeed: h.fetchFirstResponderFeed,
  buildFirstResponderDispatchPlan: h.buildFirstResponderDispatchPlan,
}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({
    selectedProject: h.selectedProject,
  }),
}));

vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => ({ user: { uid: 'u1', displayName: 'Sup', email: 's@x.cl' } }),
}));

vi.mock('../services/firebase', () => ({
  db: {},
  collection: (_db: unknown, path: string) => ({ path }),
  addDoc: h.addDoc,
  serverTimestamp: () => 'ts',
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_k: string, d?: string) => d ?? _k }),
}));

import { FirstResponderMap, resolveMedicalEmergencyTelUri } from './FirstResponderMap';

beforeEach(() => {
  cleanup();
  h.selectedProject = {
    id: 'proj-1',
    name: 'Faena Norte',
    country: 'CL',
    coordinates: { lat: -33.4, lng: -70.6 },
  };
  h.fetchFirstResponderFeed.mockReset().mockResolvedValue(feed);
  h.buildFirstResponderDispatchPlan.mockReset().mockResolvedValue({ plan });
  h.addDoc.mockReset().mockResolvedValue({ id: 'msg-1' });
});

describe('resolveMedicalEmergencyTelUri — geo/region-aware emergency dial', () => {
  it('resolves Argentina coords to tel:107 and Chile coords to tel:131', () => {
    expect(resolveMedicalEmergencyTelUri({ coords: { lat: -34.6, lng: -58.4 } })).toBe('tel:107');
    expect(resolveMedicalEmergencyTelUri({ coords: { lat: -33.4, lng: -70.6 } })).toBe('tel:131');
  });

  it('uses project regionCode when coords are missing, and universal tel:112 when both are missing', () => {
    expect(resolveMedicalEmergencyTelUri({ coords: null, regionCode: 'AR' })).toBe('tel:107');
    expect(resolveMedicalEmergencyTelUri({ coords: null })).toBe('tel:112');
  });
});

describe('<FirstResponderMap /> — orphan FirstResponderDispatchPanel wiring + Audit-P26', () => {
  async function clickBuildWhenEnabled() {
    await waitFor(() =>
      expect((screen.getByTestId('build-dispatch-plan') as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(screen.getByTestId('build-dispatch-plan'));
  }

  it('fetches the real responder feed on mount and renders coverage gaps', async () => {
    render(<FirstResponderMap />);
    await waitFor(() => expect(h.fetchFirstResponderFeed).toHaveBeenCalledWith('proj-1'));
    expect(await screen.findByTestId('coverage-gap-rescue_specialist', {}, { timeout: 5_000 })).toBeTruthy();
  });

  it('builds a dispatch plan on demand and shows the primary responder', async () => {
    render(<FirstResponderMap />);
    await clickBuildWhenEnabled();
    await waitFor(() =>
      expect(h.buildFirstResponderDispatchPlan).toHaveBeenCalledWith(
        'proj-1',
        expect.objectContaining({
          incident: expect.objectContaining({
            kind: 'medical_emergency',
            location: { lat: -33.4, lng: -70.6 },
          }),
        }),
      ),
    );
    expect(await screen.findByTestId('first-responder-primary', {}, { timeout: 5_000 })).toBeTruthy();
  });

  it('dispatching the primary posts a REAL note to the emergency channel', async () => {
    render(<FirstResponderMap />);
    await clickBuildWhenEnabled();
    const notify = await screen.findByTestId('first-responder-notify-primary', {}, { timeout: 5_000 });
    fireEvent.click(notify);
    await waitFor(() => expect(h.addDoc).toHaveBeenCalled());
    const [collRef, payload] = h.addDoc.mock.calls[0] as unknown as [
      { path: string },
      Record<string, unknown>,
    ];
    expect(collRef.path).toBe('projects/proj-1/emergency_chat');
    expect(String(payload.text)).toContain('Ana Paramédico');
    expect(payload.senderRole).toBe('first_responder_dispatch');
    expect(screen.getByTestId('first-responder-notice')).toBeInTheDocument();
  });

  it('disables build-dispatch-plan with honest notice when project has no coordinates (no Santiago fallback)', async () => {
    h.selectedProject = { id: 'proj-no-coords', name: 'Faena Sin Coords', country: 'AR' };
    render(<FirstResponderMap />);
    await waitFor(() => expect(h.fetchFirstResponderFeed).toHaveBeenCalledWith('proj-no-coords'));

    expect(screen.getByTestId('first-responder-no-coords')).toBeInTheDocument();
    expect(screen.getByTestId('build-dispatch-plan')).toBeDisabled();
    fireEvent.click(screen.getByTestId('build-dispatch-plan'));
    expect(h.buildFirstResponderDispatchPlan).not.toHaveBeenCalled();
  });

  it('renders rose role="alert" error node (NOT green notice) when addDoc rejects', async () => {
    h.addDoc.mockRejectedValueOnce(new Error('permission-denied'));
    render(<FirstResponderMap />);
    await clickBuildWhenEnabled();
    const notify = await screen.findByTestId('first-responder-notify-primary', {}, { timeout: 5_000 });
    fireEvent.click(notify);

    await waitFor(() => {
      expect(screen.getByTestId('first-responder-notice-error')).toBeInTheDocument();
    });
    expect(screen.getByTestId('first-responder-notice-error')).toHaveAttribute('role', 'alert');
    expect(screen.queryByTestId('first-responder-notice')).toBeNull();
  });

  it('resets dispatch plan and returns to coverage view when selectedProject changes', async () => {
    const { rerender } = render(<FirstResponderMap />);
    await clickBuildWhenEnabled();
    expect(await screen.findByTestId('first-responder-primary', {}, { timeout: 5_000 })).toBeTruthy();

    h.selectedProject = {
      id: 'proj-2',
      name: 'Faena Sur',
      country: 'CL',
      coordinates: { lat: -36.8, lng: -73.0 },
    };
    rerender(<FirstResponderMap />);

    expect(screen.queryByTestId('first-responder-primary')).toBeNull();
    await waitFor(() => expect(h.fetchFirstResponderFeed).toHaveBeenCalledWith('proj-2'));
  });
});

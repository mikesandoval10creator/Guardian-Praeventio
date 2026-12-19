// @vitest-environment jsdom
//
// P1 [VIDA] — Emergency page tests (ticket 439aa66d-73fe-8111-9a18-f7cdb6286b65).
//
// Verifies the four life-safety fixes:
//   1. `toggleCrisisMode` routes activation through `emergencyDeliveryOutbox`
//      (`submitEmergencyDelivery` / `subscribeEmergencyDelivery`) with honest
//      pending → accepted ACK states, never presenting delivery as a silent
//      setDoc or claiming notification without server confirmation.
//   2. Failed delivery is surfaced honestly (`NO fue notificada`), never as success.
//   3. ManDown "Último movimiento" card never renders the hardcoded "Hace 1 seg"
//      literal — displays real elapsed time while active and `--:--` when off.
//   4. Emergency contacts modal mounts the geo-aware `EmergencyAuthorityCallPanel`
//      using project country/coords instead of the hardcoded Chilean contact list.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import type { EmergencyDeliveryStatus } from '../services/emergency/emergencyDeliveryOutbox';

type SnapshotLike = {
  exists: () => boolean;
  data: () => Record<string, unknown>;
};

const mocks = vi.hoisted(() => ({
  selectedProject: {
    id: 'proj-ar-1',
    name: 'Planta Córdoba',
    country: 'AR',
    coordinates: { lat: -31.4201, lng: -64.1888 },
  } as {
    id: string;
    name: string;
    country?: string;
    coordinates?: { lat: number; lng: number };
  } | null,
  user: { uid: 'user-1', displayName: 'Supervisor' } as {
    uid: string;
    displayName?: string;
  } | null,
  isOnline: true,
  mode: 'normal' as 'normal' | 'emergency' | 'driving',
  setMode: vi.fn(),
  triggerEmergency: vi.fn(),
  manDown: {
    isActive: false,
    isAlerting: false,
    countdown: null as number | null,
    nativeManDownActive: false,
    startDetection: vi.fn(),
    stopDetection: vi.fn(),
    cancelCountdown: vi.fn(),
    acknowledgeAlert: vi.fn(),
  },
  doc: vi.fn((_db: unknown, ...segments: string[]) => ({ path: segments.join('/') })),
  onSnapshot: vi.fn(),
  onSnapshotUnsub: vi.fn(),
  setDoc: vi.fn(),
  handleFirestoreError: vi.fn(),
  submitEmergencyDelivery: vi.fn(),
  subscribeEmergencyDelivery: vi.fn(),
  deliveryUnsub: vi.fn(),
  requestWakeLock: vi.fn(),
  releaseWakeLock: vi.fn(),
}));

const TRANSLATIONS: Record<string, string> = {
  'emergency_page.title': 'Emergencias',
  'emergency_page.subtitle_default': 'Centro de Emergencias',
  'emergency_page.btn.crisis_mode': 'Modo Crisis',
  'emergency_page.btn.crisis_active': 'Crisis Activa',
  'emergency_page.btn.emergency_contacts': 'Contactos de Emergencia',
  'emergency_page.btn.download_plan': 'Descargar Plan',
  'emergency_page.btn.ai_generator': 'Generador IA',
  'emergency_page.man_down.panel_title': 'Detector Hombre Caído',
  'emergency_page.man_down.last_motion': 'Último movimiento',
  'emergency_page.man_down.one_sec_ago': 'Hace 1 seg',
  'emergency_page.man_down.native_sensor': 'Sensor nativo',
  'emergency_page.man_down.monitoring_active': 'Monitoreo activo',
  'emergency_page.man_down.system_off': 'Sistema apagado',
  'emergency_page.man_down.sensors_status': 'Estado sensores',
  'emergency_page.man_down.connected': 'Conectado',
  'emergency_page.man_down.inactive': 'Inactivo',
  'common.close': 'Cerrar',
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | Record<string, unknown>) =>
      typeof fallback === 'string' ? fallback : (TRANSLATIONS[key] ?? key),
  }),
}));

vi.mock('react-router-dom', () => ({
  Link: ({ children, to, ...rest }: { children?: React.ReactNode; to: string }) =>
    React.createElement('a', { href: to, ...rest }, children),
}));

vi.mock('framer-motion', () => {
  const Pass = ({ children, ...rest }: { children?: React.ReactNode }) =>
    React.createElement('div', rest, children);
  return {
    motion: new Proxy({}, { get: () => Pass }),
    AnimatePresence: ({ children }: { children?: React.ReactNode }) => children,
  };
});

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: mocks.selectedProject }),
}));

vi.mock('../contexts/EmergencyContext', () => ({
  useEmergency: () => ({ triggerEmergency: mocks.triggerEmergency }),
}));

vi.mock('../contexts/AppModeContext', () => ({
  useAppMode: () => ({ mode: mocks.mode, setMode: mocks.setMode }),
}));

vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => ({ user: mocks.user }),
}));

vi.mock('../hooks/useManDownDetection', () => ({
  useManDownDetection: () => mocks.manDown,
}));

vi.mock('../hooks/useEmergencyMedicalCard', () => ({
  useEmergencyMedicalCard: () => ({ card: null }),
  shareableCard: () => null,
}));

vi.mock('../hooks/useFirestoreCollection', () => ({
  useFirestoreCollection: () => ({ data: [], loading: false }),
}));

vi.mock('../hooks/useOnlineStatus', () => ({
  useOnlineStatus: () => mocks.isOnline,
}));

vi.mock('../hooks/useWakeLock', () => ({
  useWakeLock: () => ({
    isSupported: true,
    isLocked: false,
    requestWakeLock: mocks.requestWakeLock,
    releaseWakeLock: mocks.releaseWakeLock,
  }),
}));

vi.mock('../components/emergency/DynamicEvacuationMap', () => ({
  DynamicEvacuationMap: () => React.createElement('div', { 'data-testid': 'mock-evac-map' }),
}));

vi.mock('../components/emergency/EmergencyMedicalCardEditor', () => ({
  EmergencyMedicalCardEditor: () => React.createElement('div', { 'data-testid': 'mock-med-card' }),
}));

vi.mock('../components/emergency/TriageBeacon', () => ({
  TriageBeacon: () => React.createElement('div', { 'data-testid': 'mock-triage-beacon' }),
}));

vi.mock('../components/emergency/EmergencyDashboard', () => ({
  EmergencyDashboard: () => React.createElement('div', { 'data-testid': 'mock-emergency-dashboard' }),
}));

vi.mock('../components/emergency/Asesor', () => ({
  Asesor: () => React.createElement('div', { 'data-testid': 'mock-asesor' }),
}));

vi.mock('../components/dashboard/ManDownSupervisorWidget', () => ({
  ManDownSupervisorWidget: () => React.createElement('div', { 'data-testid': 'mock-mandown-widget' }),
}));

vi.mock('../services/firebase', () => ({
  db: { __brand: 'mock-db' },
  doc: (...args: [unknown, ...string[]]) => mocks.doc(...args),
  onSnapshot: (...args: unknown[]) => mocks.onSnapshot(...args),
  setDoc: (...args: unknown[]) => mocks.setDoc(...args),
  handleFirestoreError: (...args: unknown[]) => mocks.handleFirestoreError(...args),
  OperationType: { UPDATE: 'update' },
}));

vi.mock('../services/emergency/emergencyDeliveryOutbox', () => ({
  submitEmergencyDelivery: (...args: unknown[]) => mocks.submitEmergencyDelivery(...args),
  subscribeEmergencyDelivery: (...args: unknown[]) => mocks.subscribeEmergencyDelivery(...args),
}));

vi.mock('../services/gamificationService', () => ({
  awardPoints: vi.fn(),
}));

vi.mock('../utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { Emergency } from './Emergency';

describe('Emergency — P1 life-safety fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.selectedProject = {
      id: 'proj-ar-1',
      name: 'Planta Córdoba',
      country: 'AR',
      coordinates: { lat: -31.4201, lng: -64.1888 },
    };
    mocks.user = { uid: 'user-1', displayName: 'Supervisor' };
    mocks.isOnline = true;
    mocks.mode = 'normal';
    mocks.manDown = {
      isActive: false,
      isAlerting: false,
      countdown: null,
      nativeManDownActive: false,
      startDetection: vi.fn(),
      stopDetection: vi.fn(),
      cancelCountdown: vi.fn(),
      acknowledgeAlert: vi.fn(),
    };
    mocks.setDoc.mockResolvedValue(undefined);
    mocks.onSnapshot.mockImplementation(
      (_ref: unknown, onNext: (snap: SnapshotLike) => void) => {
        onNext({ exists: () => true, data: () => ({ isEmergencyActive: false }) });
        return mocks.onSnapshotUnsub;
      },
    );
    mocks.subscribeEmergencyDelivery.mockReturnValue(mocks.deliveryUnsub);
  });

  afterEach(() => {
    cleanup();
  });

  it('routes toggleCrisisMode activation through emergencyDeliveryOutbox and shows honest pending → accepted ACK transitions', async () => {
    let deliveryListener: ((status: EmergencyDeliveryStatus) => void) | null = null;
    const pendingAttempt: EmergencyDeliveryStatus = {
      clientEventId: 'crisis-ev-1',
      operation: 'activation',
      projectId: 'proj-ar-1',
      status: 'pending',
      queued: true,
    };

    mocks.submitEmergencyDelivery.mockResolvedValue(pendingAttempt);
    mocks.subscribeEmergencyDelivery.mockImplementation(
      (_id: string, listener: (status: EmergencyDeliveryStatus) => void) => {
        deliveryListener = listener;
        return mocks.deliveryUnsub;
      },
    );

    const { unmount } = render(<Emergency />);

    fireEvent.click(screen.getByRole('button', { name: /Modo Crisis/i }));

    await waitFor(() => {
      expect(mocks.submitEmergencyDelivery).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: 'activation',
          projectId: 'proj-ar-1',
          workerId: 'user-1',
          emergencyType: 'other',
          occurredAt: expect.any(String),
        }),
      );
    });

    // Pending state must NOT claim brigade notification.
    const statusBanner = screen.getByTestId('crisis-delivery-status');
    expect(statusBanner.textContent).toMatch(/Pendiente de sincronizar/i);
    expect(statusBanner.textContent).not.toMatch(/Brigada notificada/i);

    // Server ACK arrives via subscription → UI reflects real confirmation.
    act(() => {
      deliveryListener?.({
        clientEventId: 'crisis-ev-1',
        operation: 'activation',
        projectId: 'proj-ar-1',
        status: 'accepted',
        queued: false,
        ack: {
          accepted: true,
          persisted: true,
          delivered: true,
          serverEventId: 'crisis-ev-1',
          notified: 4,
        },
      });
    });

    expect(screen.getByTestId('crisis-delivery-status').textContent).toMatch(
      /confirmado por servidor.*Brigada notificada \(4\)/i,
    );

    unmount();
    expect(mocks.deliveryUnsub).toHaveBeenCalled();
  });

  it('reports delivery failure honestly and never presents it as success', async () => {
    mocks.submitEmergencyDelivery.mockResolvedValue({
      clientEventId: 'crisis-ev-401',
      operation: 'activation',
      projectId: 'proj-ar-1',
      status: 'failed',
      queued: true,
      failureKind: 'authorization',
      error: 'HTTP 401',
    } satisfies EmergencyDeliveryStatus);

    render(<Emergency />);

    fireEvent.click(screen.getByRole('button', { name: /Modo Crisis/i }));

    await waitFor(() => {
      expect(screen.getByTestId('crisis-delivery-status')).toBeInTheDocument();
    });

    const text = screen.getByTestId('crisis-delivery-status').textContent ?? '';
    expect(text).toMatch(/Error de autorización/i);
    expect(text).toMatch(/NO fue notificada/i);
    expect(text).not.toMatch(/confirmado por servidor/i);
  });

  it('never renders hardcoded "Hace 1 seg" when ManDown is active — displays real elapsed time and "--:--" when inactive', () => {
    vi.useFakeTimers();
    try {
      // Inactive state → honest "--:--".
      const { rerender } = render(<Emergency />);
      expect(screen.getByTestId('man-down-last-motion').textContent).toBe('--:--');
      expect(screen.queryByText(/Hace 1 seg/i)).not.toBeInTheDocument();

      // Active state → real elapsed counter starts at "hace 0s" and advances.
      mocks.manDown = { ...mocks.manDown, isActive: true };
      rerender(<Emergency />);

      expect(screen.getByTestId('man-down-last-motion').textContent).toBe('hace 0s');
      expect(screen.queryByText(/Hace 1 seg/i)).not.toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(65_000);
      });

      expect(screen.getByTestId('man-down-last-motion').textContent).toBe('hace 1m 5s');
    } finally {
      vi.useRealTimers();
    }
  });

  it('mounts geo-aware EmergencyAuthorityCallPanel in the contacts modal instead of hardcoded Chilean numbers', () => {
    render(<Emergency />);

    fireEvent.click(screen.getByRole('button', { name: /Contactos de Emergencia/i }));

    const wrapper = screen.getByTestId('emergency-contacts-list');
    const panel = screen.getByTestId('emergency-authority-panel');
    expect(panel).toBeInTheDocument();
    expect(wrapper.contains(panel)).toBe(true);
    // Project country is AR → Argentina numbers (107 / 100 / 101), not hardcoded CL list.
    expect(panel.textContent).toMatch(/Argentina/i);
    expect(panel.querySelector('a[href="tel:107"]')).not.toBeNull();

    // Old hardcoded Chilean contacts must not be rendered.
    expect(screen.queryByText(/ONEMI/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/CITUC/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/600 600 2247/i)).not.toBeInTheDocument();
  });
});

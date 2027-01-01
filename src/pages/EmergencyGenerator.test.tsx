// @vitest-environment jsdom
//
// P1 [VIDA] — EmergencyGenerator tests (ticket 439aa66d-73fe-8159-8061-dbb4baffc993).
//
// Verifies the four life-safety fixes:
//   1. "Activar Emergencia" routes through `emergencyDeliveryOutbox` (never
//      unauthenticated fetch or direct `brigadeNotified: true` Firestore write)
//      and displays honest delivery states (pending / accepted / failed).
//   2. Tab "Evacuación" renders NO fabricated routes or meeting points — shows
//      an honest empty state until a real plan is generated.
//   3. Tab "Brigada" subscribes to `projects/{id}/brigade_config/assignments`
//      via `onSnapshot`, loads persisted responsables, shows honest empty state
//      when missing, and persists updates via `setDoc(..., { merge: true })`.
//   4. Cleans up Firestore and outbox subscriptions on unmount.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import type { EmergencyDeliveryStatus } from '../services/emergency/emergencyDeliveryOutbox';

type SnapshotLike = {
  exists: () => boolean;
  data: () => Record<string, unknown>;
};

const mocks = vi.hoisted(() => ({
  selectedProject: { id: 'proj-1', name: 'Faena Norte', industry: 'Minería' } as {
    id: string;
    name: string;
    industry?: string;
  } | null,
  user: { uid: 'user-1', email: 'prev@praeventio.net', displayName: 'Prevencionista' } as {
    uid: string;
    email?: string;
    displayName?: string;
  } | null,
  isOnline: true,
  addNode: vi.fn(),
  showToast: vi.fn(),
  dismissToast: vi.fn(),
  generateEmergencyPlanJSON: vi.fn(),
  doc: vi.fn((_db: unknown, ...segments: string[]) => ({ path: segments.join('/') })),
  collection: vi.fn((_db: unknown, ...segments: string[]) => ({ path: segments.join('/') })),
  addDoc: vi.fn(),
  setDoc: vi.fn(),
  onSnapshot: vi.fn(),
  onSnapshotUnsub: vi.fn(),
  submitEmergencyDelivery: vi.fn(),
  subscribeEmergencyDelivery: vi.fn(),
  deliveryUnsub: vi.fn(),
  postEmergencyBrigadeAssignment: vi.fn(),
  postEmergencyProtocol: vi.fn(),
}));

vi.mock('../services/emergency/emergencyWriteClient', () => ({
  postEmergencyBrigadeAssignment: (...args: unknown[]) =>
    mocks.postEmergencyBrigadeAssignment(...args),
  postEmergencyProtocol: (...args: unknown[]) =>
    mocks.postEmergencyProtocol(...args),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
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

vi.mock('react-markdown', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
}));
vi.mock('remark-math', () => ({ default: () => undefined }));
vi.mock('rehype-katex', () => ({ default: () => undefined }));
vi.mock('katex/dist/katex.min.css', () => ({}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: mocks.selectedProject }),
}));

vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => ({ user: mocks.user }),
}));

vi.mock('../hooks/useFirestoreCollection', () => ({
  useFirestoreCollection: () => ({ data: [] }),
}));

vi.mock('../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({ addNode: mocks.addNode }),
}));

vi.mock('../hooks/useOnlineStatus', () => ({
  useOnlineStatus: () => mocks.isOnline,
}));

vi.mock('../hooks/useToast', () => ({
  useToast: () => ({
    toasts: [],
    show: mocks.showToast,
    dismiss: mocks.dismissToast,
  }),
}));

vi.mock('../components/shared/ToastContainer', () => ({
  ToastContainer: () => null,
}));

vi.mock('../components/shared/Tooltip', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children),
}));

vi.mock('../services/firebase', () => ({
  db: { __brand: 'mock-db' },
  storage: { __brand: 'mock-storage' },
  ref: vi.fn(),
  uploadBytes: vi.fn(),
}));

vi.mock('firebase/firestore', () => ({
  where: vi.fn((...args: unknown[]) => args),
  collection: (...args: [unknown, ...string[]]) => mocks.collection(...args),
  addDoc: (...args: unknown[]) => mocks.addDoc(...args),
  serverTimestamp: () => 'SERVER_TS',
  doc: (...args: [unknown, ...string[]]) => mocks.doc(...args),
  setDoc: (...args: unknown[]) => mocks.setDoc(...args),
  onSnapshot: (...args: unknown[]) => mocks.onSnapshot(...args),
}));

vi.mock('../services/emergency/emergencyDeliveryOutbox', () => ({
  submitEmergencyDelivery: (...args: unknown[]) => mocks.submitEmergencyDelivery(...args),
  subscribeEmergencyDelivery: (...args: unknown[]) => mocks.subscribeEmergencyDelivery(...args),
}));

vi.mock('../services/geminiService', () => ({
  generateEmergencyPlanJSON: (...args: unknown[]) => mocks.generateEmergencyPlanJSON(...args),
}));

vi.mock('../utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { EmergencyGenerator } from './EmergencyGenerator';

describe('EmergencyGenerator — P1 life-safety fixes', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.selectedProject = { id: 'proj-1', name: 'Faena Norte', industry: 'Minería' };
    mocks.user = { uid: 'user-1', email: 'prev@praeventio.net', displayName: 'Prevencionista' };
    mocks.isOnline = true;
    mocks.setDoc.mockResolvedValue(undefined);
    mocks.postEmergencyBrigadeAssignment.mockResolvedValue({
      roleKey: 'jefe',
      responsable: 'Carla Muñoz',
      audited: true,
    });
    mocks.postEmergencyProtocol.mockResolvedValue({
      id: 'proto-1',
      documentId: 'doc-1',
      audited: true,
    });
    mocks.onSnapshot.mockImplementation(
      (_ref: unknown, onNext: (snap: SnapshotLike) => void) => {
        onNext({ exists: () => false, data: () => ({}) });
        return mocks.onSnapshotUnsub;
      },
    );
    mocks.subscribeEmergencyDelivery.mockReturnValue(mocks.deliveryUnsub);
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    cleanup();
    fetchSpy.mockRestore();
  });

  it('routes "Activar Emergencia" through emergencyDeliveryOutbox and shows honest pending → accepted transitions without unauthenticated fetch', async () => {
    let deliveryListener: ((status: EmergencyDeliveryStatus) => void) | null = null;
    const pendingAttempt: EmergencyDeliveryStatus = {
      clientEventId: 'emergency-ev-1',
      operation: 'activation',
      projectId: 'proj-1',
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

    const { unmount } = render(<EmergencyGenerator />);

    fireEvent.click(screen.getByRole('button', { name: 'Brigada' }));
    fireEvent.click(screen.getByRole('button', { name: /Activar Emergencia/i }));

    await waitFor(() => {
      expect(mocks.submitEmergencyDelivery).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: 'activation',
          projectId: 'proj-1',
          workerId: 'user-1',
          emergencyType: 'other',
          occurredAt: expect.any(String),
        }),
      );
    });

    // Must NOT call unauthenticated fetch or write brigadeNotified: true directly.
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mocks.addDoc).not.toHaveBeenCalled();

    // Pending state must NOT claim "Brigada notificada".
    const statusEl = screen.getByTestId('activation-delivery-status');
    expect(statusEl.textContent).toMatch(/Pendiente de sincronizar/i);
    expect(statusEl.textContent).not.toMatch(/Brigada notificada/i);

    // Once the outbox receives a real server ACK, UI updates live.
    act(() => {
      deliveryListener?.({
        clientEventId: 'emergency-ev-1',
        operation: 'activation',
        projectId: 'proj-1',
        status: 'accepted',
        queued: false,
        ack: {
          accepted: true,
          persisted: true,
          delivered: true,
          serverEventId: 'emergency-ev-1',
          notified: 3,
        },
      });
    });

    expect(screen.getByTestId('activation-delivery-status').textContent).toMatch(
      /confirmada por servidor.*Brigada notificada \(3\)/i,
    );

    unmount();
    expect(mocks.deliveryUnsub).toHaveBeenCalled();
  });

  it('reports authorization/delivery failure honestly and never claims "Brigada notificada"', async () => {
    mocks.submitEmergencyDelivery.mockResolvedValue({
      clientEventId: 'emergency-ev-401',
      operation: 'activation',
      projectId: 'proj-1',
      status: 'failed',
      queued: true,
      failureKind: 'authorization',
      error: 'HTTP 401',
    } satisfies EmergencyDeliveryStatus);

    render(<EmergencyGenerator />);

    fireEvent.click(screen.getByRole('button', { name: 'Brigada' }));
    fireEvent.click(screen.getByRole('button', { name: /Activar Emergencia/i }));

    await waitFor(() => {
      expect(screen.getByTestId('activation-delivery-status')).toBeInTheDocument();
    });

    const text = screen.getByTestId('activation-delivery-status').textContent ?? '';
    expect(text).toMatch(/Error de autorización/i);
    expect(text).toMatch(/NO fue notificada/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('renders honest empty state in Evacuación tab with zero fabricated routes or meeting points', () => {
    render(<EmergencyGenerator />);

    fireEvent.click(screen.getByRole('button', { name: 'Evacuación' }));

    expect(screen.getByTestId('evacuation-empty-state')).toBeInTheDocument();
    expect(
      screen.getByText(/No hay rutas de evacuación ni puntos de encuentro definidos/i),
    ).toBeInTheDocument();

    // None of the previously hardcoded fake routes or capacities may appear.
    expect(screen.queryByText(/Ruta A:/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Estacionamiento exterior norte/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/PE-1:/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/capacidad 80 personas/i)).not.toBeInTheDocument();
  });

  it('shows real evacuation steps in Evacuación tab when a plan has been generated', async () => {
    mocks.generateEmergencyPlanJSON.mockResolvedValue({
      objetivo: 'Proteger al personal ante incendio en bodega.',
      alcance: 'Toda la faena norte.',
      marcoLegal: ['DS 594'],
      cadenaMando: ['Jefe de Emergencia'],
      accionesInmediatas: ['Activar alarma'],
      evacuacion: ['Evacuar por acceso sur despejado', 'Reunirse en zona segura señalizada'],
      equipos: ['Extintor PQS'],
    });

    render(<EmergencyGenerator />);

    fireEvent.change(screen.getByPlaceholderText(/Incendio en Bodega/i), {
      target: { value: 'Incendio Bodega' },
    });
    fireEvent.change(screen.getByPlaceholderText(/Describe el contexto/i), {
      target: { value: 'Fuego en sector de residuos inflamables' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Generar con IA/i }));

    await waitFor(() => {
      expect(screen.getByText('Proteger al personal ante incendio en bodega.')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Evacuación' }));

    expect(screen.queryByTestId('evacuation-empty-state')).not.toBeInTheDocument();
    expect(screen.getByText('Evacuar por acceso sur despejado')).toBeInTheDocument();
    expect(screen.getByText('Reunirse en zona segura señalizada')).toBeInTheDocument();
  });

  it('loads persisted brigade assignments from Firestore onSnapshot and cleans up on unmount', () => {
    mocks.onSnapshot.mockImplementation(
      (_ref: unknown, onNext: (snap: SnapshotLike) => void) => {
        onNext({
          exists: () => true,
          data: () => ({
            jefe: 'Ana Soto',
            incendio: 'Luis Pérez',
          }),
        });
        return mocks.onSnapshotUnsub;
      },
    );

    const { unmount } = render(<EmergencyGenerator />);

    expect(mocks.doc).toHaveBeenCalledWith(
      expect.anything(),
      'projects',
      'proj-1',
      'brigade_config',
      'assignments',
    );
    expect(mocks.onSnapshot).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Brigada' }));

    expect(screen.getByText('Asignado: Ana Soto')).toBeInTheDocument();
    expect(screen.getByText('Asignado: Luis Pérez')).toBeInTheDocument();
    expect(screen.queryByTestId('brigada-empty-state')).not.toBeInTheDocument();

    unmount();
    expect(mocks.onSnapshotUnsub).toHaveBeenCalledTimes(1);
  });

  it('shows honest empty state when brigade_config/assignments does not exist and saves via audited brigade endpoint', async () => {
    render(<EmergencyGenerator />);

    fireEvent.click(screen.getByRole('button', { name: 'Brigada' }));

    expect(screen.getByTestId('brigada-empty-state')).toBeInTheDocument();

    const jefeInput = screen.getByLabelText('Responsable para Jefe de Emergencia');
    fireEvent.change(jefeInput, { target: { value: 'Carla Muñoz' } });

    const saveButtons = screen.getAllByRole('button', { name: 'Guardar' });
    fireEvent.click(saveButtons[0]);

    await waitFor(() => {
      expect(mocks.postEmergencyBrigadeAssignment).toHaveBeenCalledWith({
        projectId: 'proj-1',
        roleKey: 'jefe',
        responsable: 'Carla Muñoz',
      });
    });
    expect(mocks.setDoc).not.toHaveBeenCalled();
  });
});

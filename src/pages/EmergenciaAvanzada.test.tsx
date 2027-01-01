// @vitest-environment jsdom
//
// B.3 (VIDA) + Audit-P21 (ticket 439aa66d-73fe-8168-8e56-fbf6037b31a8)
// EmergenciaAvanzada SOS alerts, uncapped roll-call (>50 workers), visible
// markWorker/chat write errors, and activationDelivery reset on project switch.

import type { ReactNode, HTMLAttributes } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, fireEvent, waitFor } from '@testing-library/react';
import { NodeType, type RiskNode } from '../types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_k: string, fallback?: string) => (typeof fallback === 'string' ? fallback : _k),
  }),
}));

vi.mock('framer-motion', () => ({
  AnimatePresence: ({ children }: { children?: ReactNode }) => <>{children}</>,
  motion: {
    div: (props: { children?: ReactNode } & Record<string, unknown>) => {
      const { children, initial: _i, animate: _a, exit: _e, ...rest } = props;
      return <div {...(rest as HTMLAttributes<HTMLDivElement>)}>{children}</div>;
    },
  },
}));

let mockProject: { id: string; name: string; tenantId?: string; country?: string } | null = null;
const mockFirebaseState = vi.hoisted(() => ({
  user: { uid: 'u1', email: 'u1@test.com' },
  isAdmin: true,
  userRole: 'supervisor',
}));
vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: mockProject }),
}));
vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => mockFirebaseState,
}));

// Deep-link plumbing: configurable ?query and a neutralized realignment hook
// (its own logic is unit-tested in useDeepLinkProjectSync.test).
let mockSearchParams = new URLSearchParams('');
const mockDeepLink = vi.hoisted(() => ({
  status: 'idle' as 'idle' | 'aligned' | 'resolving' | 'not-member',
  targetProjectId: null as string | null,
}));
vi.mock('react-router-dom', () => ({
  useSearchParams: () => [mockSearchParams],
}));
vi.mock('../hooks/useDeepLinkProjectSync', () => ({
  useDeepLinkProjectSync: () => mockDeepLink,
}));

vi.mock('../hooks/useAcousticSOS', () => ({
  useAcousticSOS: () => ({ isActive: false, start: vi.fn(), stop: vi.fn() }),
}));
vi.mock('../hooks/useSeismicMonitor', () => ({
  useSeismicMonitor: () => ({ earthquakes: [], criticalAlert: null }),
}));
const collectionData = vi.hoisted(() => new Map<string, unknown[]>());
vi.mock('../hooks/useFirestoreCollection', () => ({
  useFirestoreCollection: (path: string | null) => ({
    data: path ? collectionData.get(path) ?? [] : [],
  }),
}));
let mockRiskNodes: RiskNode[] = [];
vi.mock('../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({ nodes: mockRiskNodes }),
}));

vi.mock('../components/shared/Card', () => ({
  Card: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));
vi.mock('../components/shared/Tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock('../components/shared/ConfirmDialog', () => ({
  ConfirmDialog: ({
    isOpen,
    title,
    onConfirm,
  }: { isOpen: boolean; title: string; onConfirm: () => void }) =>
    isOpen ? <button data-testid="confirm-emergency" onClick={onConfirm}>{title}</button> : null,
}));
vi.mock('../utils/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const emergencyDeliveryState = vi.hoisted(() => ({
  submit: vi.fn(),
  unsubscribe: vi.fn(),
  subscribe: vi.fn(),
}));
const zkWrites = vi.hoisted(() => ({
  writeNodesDebounced: vi.fn(),
}));
vi.mock('../services/zettelkasten/persistence/writeNode', () => ({
  writeNodesDebounced: (...args: unknown[]) => zkWrites.writeNodesDebounced(...args),
}));
vi.mock('../services/emergency/emergencyDeliveryOutbox', () => ({
  submitEmergencyDelivery: (...args: unknown[]) =>
    (emergencyDeliveryState.submit as (...items: unknown[]) => unknown)(...args),
  subscribeEmergencyDelivery: (...args: unknown[]) =>
    (emergencyDeliveryState.subscribe as (...items: unknown[]) => unknown)(...args),
}));

// firebase service: capture each onSnapshot handler AND any limit constraint
// so tests fail if an accidental limit(50) truncates >50 roll-call docs.
type SnapDoc = { id: string; data: () => Record<string, unknown> };
type FakeSnap = { docs: SnapDoc[] };
const snapshotHandlers = new Map<string, (snap: FakeSnap) => void>();
const firebaseWrites = vi.hoisted(() => ({
  addDoc: vi.fn(async () => ({ id: 'new-doc' })),
  setDoc: vi.fn(async () => undefined),
  updateDoc: vi.fn(async () => undefined),
  postEmergencyChatMessage: vi.fn(async () => ({ id: 'chat-doc', audited: true })),
  postEmergencyWorkerSafety: vi.fn(async () => ({ workerId: 'w-1', status: 'safe' as const, audited: true })),
}));

vi.mock('../services/emergency/emergencyWriteClient', () => ({
  postEmergencyChatMessage: (...args: unknown[]) =>
    (firebaseWrites.postEmergencyChatMessage as (...a: unknown[]) => unknown)(...args),
  postEmergencyWorkerSafety: (...args: unknown[]) =>
    (firebaseWrites.postEmergencyWorkerSafety as (...a: unknown[]) => unknown)(...args),
}));

vi.mock('../services/firebase', () => ({
  db: {},
  serverTimestamp: () => ({ __serverTimestamp: true }),
  collection: (_db: unknown, path: string) => ({ __path: path }),
  query: (col: { __path: string }, ...constraints: Array<{ __limit?: number }>) => {
    const limitConstraint = constraints.find((c) => typeof c?.__limit === 'number')?.__limit;
    return { __path: col.__path, __limit: limitConstraint };
  },
  where: (...args: unknown[]) => ({ __where: args }),
  orderBy: (...args: unknown[]) => ({ __orderBy: args }),
  limit: (n: number) => ({ __limit: n }),
  doc: (_db: unknown, path: string, id?: string) => ({ __path: id ? `${path}/${id}` : path }),
  addDoc: (...args: unknown[]) => (firebaseWrites.addDoc as (...a: unknown[]) => unknown)(...args),
  updateDoc: (...args: unknown[]) => (firebaseWrites.updateDoc as (...a: unknown[]) => unknown)(...args),
  setDoc: (...args: unknown[]) => (firebaseWrites.setDoc as (...a: unknown[]) => unknown)(...args),
  onSnapshot: (
    q: { __path: string; __limit?: number },
    onNext: (snap: FakeSnap) => void,
    _onError?: (err: unknown) => void,
  ) => {
    const wrapped = (snap: FakeSnap) => {
      const docs = typeof q.__limit === 'number' ? snap.docs.slice(0, q.__limit) : snap.docs;
      onNext({ docs });
    };
    snapshotHandlers.set(q.__path, wrapped);
    return () => snapshotHandlers.delete(q.__path);
  },
}));

import { EmergenciaAvanzada, summarizeEmergencyZkNodes } from './EmergenciaAvanzada';

function makeEmergencyZkNode(
  id: string,
  projectId: string,
  canonicalKind: string,
  useSourceType = false,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.EMERGENCY,
    title: id,
    description: '',
    tags: [],
    connections: [],
    metadata: useSourceType ? { sourceType: canonicalKind } : { canonicalKind },
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
  };
}

const sosDoc = (
  id: string,
  overrides: Record<string, unknown> = {},
): SnapDoc => ({
  id,
  data: () => ({
    type: 'sos',
    uid: `worker-${id}`,
    userEmail: `${id}@faena.cl`,
    projectId: 'p1',
    geo: { lat: -33.45, lng: -70.66 },
    clientTimestamp: null,
    createdAt: { toMillis: () => Date.now() - 60_000 },
    ...overrides,
  }),
});

beforeEach(() => {
  snapshotHandlers.clear();
  collectionData.clear();
  mockRiskNodes = [];
  firebaseWrites.addDoc.mockReset().mockResolvedValue({ id: 'new-doc' });
  firebaseWrites.setDoc.mockReset().mockResolvedValue(undefined);
  firebaseWrites.postEmergencyChatMessage.mockReset().mockResolvedValue({ id: 'chat-doc', audited: true });
  firebaseWrites.postEmergencyWorkerSafety.mockReset().mockResolvedValue({ workerId: 'w-1', status: 'safe', audited: true });
  firebaseWrites.updateDoc.mockReset().mockResolvedValue(undefined);
  mockFirebaseState.isAdmin = true;
  mockFirebaseState.userRole = 'supervisor';
  mockProject = { id: 'p1', name: 'Faena Norte', tenantId: 'tA' };
  mockSearchParams = new URLSearchParams('');
  mockDeepLink.status = 'idle';
  mockDeepLink.targetProjectId = null;
  emergencyDeliveryState.submit.mockReset();
  emergencyDeliveryState.unsubscribe.mockReset();
  emergencyDeliveryState.subscribe.mockReset().mockReturnValue(emergencyDeliveryState.unsubscribe);
  emergencyDeliveryState.submit.mockResolvedValue({
    clientEventId: 'activation-1',
    operation: 'activation',
    projectId: 'p1',
    status: 'accepted',
    queued: true,
    ack: { accepted: true, persisted: true, delivered: true, serverEventId: 'activation-1' },
  });
  // jsdom doesn't implement scrollIntoView; the deep-link focus effect calls it.
  Element.prototype.scrollIntoView = vi.fn();
});

describe('<EmergenciaAvanzada /> — SOS de trabajadores (B.3 VIDA)', () => {
  it('blocks a rejected push project before creating any project listeners', () => {
    mockSearchParams = new URLSearchParams('projectId=p2&source=push');
    mockDeepLink.status = 'not-member';
    mockDeepLink.targetProjectId = 'p2';

    render(<EmergenciaAvanzada />);

    expect(snapshotHandlers.size).toBe(0);
    expect(screen.getByText(/no tienes acceso a este proyecto/i)).toBeInTheDocument();
  });

  it('blocks the old project during an in-flight realignment', () => {
    mockSearchParams = new URLSearchParams('projectId=p2&source=push');
    mockDeepLink.status = 'aligned';
    mockDeepLink.targetProjectId = 'p2';

    render(<EmergenciaAvanzada />);

    expect(snapshotHandlers.size).toBe(0);
    expect(screen.getByText(/cargando el proyecto de la emergencia/i)).toBeInTheDocument();
  });

  it('keeps activation pending until the server ACK arrives', async () => {
    let resolveDelivery!: (value: unknown) => void;
    emergencyDeliveryState.submit.mockImplementation(
      () => new Promise((resolve) => { resolveDelivery = resolve; }),
    );
    render(<EmergenciaAvanzada />);

    await act(async () => {
      screen.getByRole('button', { name: /Activar Emergencia/i }).click();
    });
    await act(async () => {
      screen.getByTestId('confirm-emergency').click();
    });
    expect(screen.getByTestId('emergency-delivery-status').textContent).toMatch(/pendiente/i);
    expect(screen.queryByText(/notificada|confirmada por servidor/i)).toBeNull();

    await act(async () => {
      resolveDelivery({
        clientEventId: 'activation-1',
        operation: 'activation',
        projectId: 'p1',
        status: 'accepted',
        queued: true,
        ack: { accepted: true, persisted: true, delivered: true, serverEventId: 'activation-1' },
      });
      await Promise.resolve();
    });
    expect(screen.getByTestId('emergency-delivery-status').textContent).toMatch(/confirmada por servidor/i);
  });

  it('subscribes to tenants/{project.tenantId}/emergency_alerts', () => {
    render(<EmergenciaAvanzada />);
    expect(snapshotHandlers.has('tenants/tA/emergency_alerts')).toBe(true);
  });

  it('falls back to projectId as tenantId when the project has none (server parity)', () => {
    mockProject = { id: 'p1', name: 'Faena Norte' };
    render(<EmergenciaAvanzada />);
    expect(snapshotHandlers.has('tenants/p1/emergency_alerts')).toBe(true);
  });

  it('renders the SOS banner with count, rows and the Maps link', () => {
    render(<EmergenciaAvanzada />);
    const push = snapshotHandlers.get('tenants/tA/emergency_alerts');
    expect(push).toBeDefined();

    act(() => push!({ docs: [sosDoc('a1'), sosDoc('a2', { geo: null })] }));

    expect(screen.getByTestId('sos-alerts-banner')).toBeInTheDocument();
    expect(screen.getByTestId('sos-alerts-count').textContent).toBe('2');
    expect(screen.getAllByTestId('sos-alert-row')).toHaveLength(2);
    expect(screen.getByText('a1@faena.cl')).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Ver ubicación' }) as HTMLAnchorElement;
    expect(link.href).toContain('google.com/maps?q=-33.45,-70.66');
  });

  it('highlights the deep-linked SOS row when arrived from a push (?alertId)', () => {
    mockSearchParams = new URLSearchParams('alertId=a2&source=push');
    render(<EmergenciaAvanzada />);
    const push = snapshotHandlers.get('tenants/tA/emergency_alerts');
    act(() => push!({ docs: [sosDoc('a1'), sosDoc('a2', { geo: null })] }));

    const focused = screen
      .getAllByTestId('sos-alert-row')
      .filter((r) => r.getAttribute('data-focused') === 'true');
    expect(focused).toHaveLength(1);
    expect(focused[0].textContent).toContain('a2@faena.cl');
  });

  it('filters stale alerts (>24 h) and hides the banner when nothing is recent', () => {
    render(<EmergenciaAvanzada />);
    const push = snapshotHandlers.get('tenants/tA/emergency_alerts');

    act(() =>
      push!({
        docs: [sosDoc('old', { createdAt: { toMillis: () => Date.now() - 25 * 60 * 60 * 1000 } })],
      }),
    );
    expect(screen.queryByTestId('sos-alerts-banner')).not.toBeInTheDocument();

    act(() => push!({ docs: [] }));
    expect(screen.queryByTestId('sos-alerts-banner')).not.toBeInTheDocument();
  });

  it('shows one-tap authority numbers on the emergency dashboard (region from project)', () => {
    mockProject = { id: 'p1', name: 'Faena Norte', tenantId: 'tA', country: 'CL' };
    render(<EmergenciaAvanzada />);
    const panel = screen.getByTestId('emergency-authority-panel');
    const hrefs = Array.from(panel.querySelectorAll('a[href^="tel:"]')).map((a) =>
      a.getAttribute('href'),
    );
    expect(hrefs).toContain('tel:131');
    expect(hrefs).toContain('tel:132');
    expect(hrefs).toContain('tel:133');
  });

  it('falls back to GPS coords (not CL) when the project has no country set', () => {
    // Faena in Argentina with no `country` field — the pre-fix hardcoded
    // `?? 'CL'` would show Chilean 131/132/133 here, which is wrong and
    // dangerous for a life-safety panel.
    mockProject = {
      id: 'p1',
      name: 'Faena Norte',
      tenantId: 'tA',
      coordinates: { lat: -34.6, lng: -58.4 },
    } as unknown as typeof mockProject;
    render(<EmergenciaAvanzada />);
    const panel = screen.getByTestId('emergency-authority-panel');
    const hrefs = Array.from(panel.querySelectorAll('a[href^="tel:"]')).map((a) =>
      a.getAttribute('href'),
    );
    expect(hrefs).toContain('tel:107');
    expect(hrefs).not.toContain('tel:131');
  });

  it('hides third-party roll-call controls from a plain worker but keeps self controls', async () => {
    mockFirebaseState.isAdmin = false;
    mockFirebaseState.userRole = 'worker';
    collectionData.set('projects/p1/emergency_events', [{
      id: 'event-1',
      type: 'general',
      status: 'active',
      startedBy: 'supervisor-1',
      startedAt: '2026-09-26T00:00:00.000Z',
      active: true,
    }]);
    collectionData.set('projects/p1/workers', [
      { id: 'u1', name: 'Yo', role: 'Trabajador' },
      { id: 'other-worker', name: 'Otra persona', role: 'Trabajador' },
    ]);

    render(<EmergenciaAvanzada />);
    await act(async () => {
      screen.getByRole('button', { name: /brigadas y recursos/i }).click();
    });

    expect(screen.getByRole('button', { name: 'Marcar a Yo como seguro' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Marcar a Otra persona como seguro' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Marcar a Otra persona en peligro' })).not.toBeInTheDocument();
  });
});

describe('<EmergenciaAvanzada /> — Audit-P21 roll-call, write errors, and project switch', () => {
  it('does NOT truncate emergency_safety roll-call at 50: counts all 60 safe workers', () => {
    collectionData.set('projects/p1/emergency_events', [{
      id: 'event-60',
      type: 'Sismo M6.2',
      status: 'active',
      startedBy: 'supervisor-1',
      startedAt: '2026-12-19T00:00:00.000Z',
      active: true,
    }]);
    const sixtyWorkers = Array.from({ length: 60 }, (_, idx) => ({
      id: `w-${idx + 1}`,
      name: `Trabajador ${idx + 1}`,
      role: 'Operario',
    }));
    collectionData.set('projects/p1/workers', sixtyWorkers);

    render(<EmergenciaAvanzada />);
    const pushSafety = snapshotHandlers.get('projects/p1/emergency_safety');
    expect(pushSafety).toBeDefined();

    act(() => {
      pushSafety!({
        docs: sixtyWorkers.map((w) => ({
          id: w.id,
          data: () => ({ workerId: w.id, status: 'safe' }),
        })),
      });
    });

    expect(screen.getByTestId('rollcall-safe-count').textContent).toContain('60');
    expect(screen.getByTestId('rollcall-unknown-count').textContent).toContain('0');
  });

  it('markWorker includes activationEventId and surfaces visible alert when audited safety endpoint rejects', async () => {
    firebaseWrites.postEmergencyWorkerSafety.mockRejectedValueOnce(new Error('permission-denied'));
    collectionData.set('projects/p1/emergency_events', [{
      id: 'event-active-9',
      type: 'Incendio',
      status: 'active',
      startedBy: 'supervisor-1',
      startedAt: '2026-12-19T00:00:00.000Z',
      active: true,
    }]);
    collectionData.set('projects/p1/workers', [
      { id: 'w-1', name: 'Carlos', role: 'Operario' },
    ]);

    render(<EmergenciaAvanzada />);
    await act(async () => {
      screen.getByRole('button', { name: /brigadas y recursos/i }).click();
    });

    await act(async () => {
      screen.getByRole('button', { name: 'Marcar a Carlos como seguro' }).click();
    });

    expect(firebaseWrites.postEmergencyWorkerSafety).toHaveBeenCalledWith({
      projectId: 'p1',
      workerId: 'w-1',
      status: 'safe',
      activationEventId: 'event-active-9',
    });

    await waitFor(() => {
      expect(screen.getByTestId('mark-worker-error')).toBeInTheDocument();
    });
    // Worker list stays visible so the supervisor can retry.
    expect(screen.getByText('Carlos')).toBeInTheDocument();
  });

  it('sendMessage surfaces visible error alert and preserves chat input when audited chat endpoint rejects', async () => {
    firebaseWrites.postEmergencyChatMessage.mockRejectedValueOnce(new Error('network-failed'));
    collectionData.set('projects/p1/emergency_events', [{
      id: 'event-chat-1',
      type: 'Sismo',
      status: 'active',
      startedBy: 'supervisor-1',
      startedAt: '2026-12-19T00:00:00.000Z',
      active: true,
    }]);

    render(<EmergenciaAvanzada />);
    await act(async () => {
      screen.getByRole('button', { name: /canal de emergencia/i }).click();
    });

    const input = screen.getByPlaceholderText('Mensaje de emergencia...') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Sector B despejado' } });
    await act(async () => {
      screen.getByRole('button', { name: 'Enviar mensaje' }).click();
    });

    await waitFor(() => {
      expect(screen.getByTestId('chat-send-error')).toBeInTheDocument();
    });
    expect(input.value).toBe('Sector B despejado');
  });

  it('resets activationDelivery banner and unsubscribes when selected project changes', async () => {
    const { rerender } = render(<EmergenciaAvanzada />);

    await act(async () => {
      screen.getByRole('button', { name: /Activar Emergencia/i }).click();
    });
    await act(async () => {
      screen.getByTestId('confirm-emergency').click();
      await Promise.resolve();
    });

    expect(screen.getByTestId('emergency-delivery-status')).toBeInTheDocument();

    mockProject = { id: 'p2', name: 'Faena Sur', tenantId: 'tB' };
    rerender(<EmergenciaAvanzada />);

    expect(screen.queryByTestId('emergency-delivery-status')).not.toBeInTheDocument();
    expect(emergencyDeliveryState.unsubscribe).toHaveBeenCalled();
  });

  it('F8-3: emits protocol ZK nodes on trigger, resolve, rescue, and medevac actions', async () => {
    zkWrites.writeNodesDebounced.mockReset();
    collectionData.set('projects/p1/emergency_events', [{
      id: 'event-zk-1',
      type: 'Sismo',
      status: 'active',
      startedBy: 'supervisor-1',
      startedAt: '2026-12-29T00:00:00.000Z',
      active: true,
    }]);

    render(<EmergenciaAvanzada />);
    await act(async () => {
      screen.getByRole('button', { name: /brigadas y recursos/i }).click();
    });

    fireEvent.click(screen.getByTestId('btn-dispatch-rescue'));
    fireEvent.click(screen.getByTestId('btn-dispatch-medevac'));

    const emittedTypes = () =>
      zkWrites.writeNodesDebounced.mock.calls.flatMap((c) =>
        Array.isArray(c[0]) ? c[0].map((n: { type?: string }) => n?.type) : [],
      );
    expect(emittedTypes()).toContain('rescue-team-dispatched');
    expect(emittedTypes()).toContain('medevac-dispatched');

    // Switch protocol selector to lockdown, resolve active emergency
    fireEvent.change(screen.getByTestId('emergency-protocol-select'), {
      target: { value: 'lockdown-triggered' },
    });
    await act(async () => {
      screen.getByRole('button', { name: /Resolver Emergencia/i }).click();
    });
    await act(async () => {
      screen.getByTestId('confirm-emergency').click();
      await Promise.resolve();
    });
    expect(emittedTypes()).toContain('evacuation-completed');
  });

  it('F8-3: emits evacuation-triggered when activating a new emergency', async () => {
    zkWrites.writeNodesDebounced.mockReset();
    render(<EmergenciaAvanzada />);

    await act(async () => {
      screen.getByRole('button', { name: /Activar Emergencia/i }).click();
    });
    await act(async () => {
      screen.getByTestId('confirm-emergency').click();
      await Promise.resolve();
    });

    const emittedTypes = zkWrites.writeNodesDebounced.mock.calls.flatMap((c) =>
      Array.isArray(c[0]) ? c[0].map((n: { type?: string }) => n?.type) : [],
    );
    expect(emittedTypes).toContain('evacuation-triggered');
  });

  it('hides emergencia-zk-summary when there are no matching ZK nodes', () => {
    mockRiskNodes = [makeEmergencyZkNode('n-other', 'p1', 'near-miss')];
    render(<EmergenciaAvanzada />);
    expect(screen.queryByTestId('emergencia-zk-summary')).toBeNull();
  });

  it('renders emergencia-zk-summary isolated to the active project', () => {
    mockRiskNodes = [
      makeEmergencyZkNode('e1', 'p1', 'evacuation-triggered'),
      makeEmergencyZkNode('e2', 'p1', 'gas-dispersion-plume'),
      makeEmergencyZkNode('e3', 'p1', 'seismic-event', true),
      makeEmergencyZkNode('e4', 'p2', 'tsunami-warning'),
    ];
    render(<EmergenciaAvanzada />);
    const strip = screen.getByTestId('emergencia-zk-summary');
    expect(strip.textContent).toContain('Protocolos: 1');
    expect(strip.textContent).toContain('Plumas/Hazmat: 1');
    expect(strip.textContent).toContain('Amenazas naturales: 1');
  });
});

describe('summarizeEmergencyZkNodes', () => {
  it('returns zeros when projectId is missing', () => {
    const nodes = [makeEmergencyZkNode('e1', 'p1', 'seismic-event')];
    expect(summarizeEmergencyZkNodes(nodes, null)).toEqual({
      protocols: 0,
      plumes: 0,
      naturalHazards: 0,
      total: 0,
    });
  });

  it('counts protocols, plumes and natural hazards per project and ignores unrelated kinds', () => {
    const nodes = [
      makeEmergencyZkNode('e1', 'p1', 'medevac-dispatched'),
      makeEmergencyZkNode('e2', 'p1', 'plume-zone-red'),
      makeEmergencyZkNode('e3', 'p1', 'wildfire-proximity', true),
      makeEmergencyZkNode('e4', 'p1', 'permit-issued'),
      makeEmergencyZkNode('e5', 'p2', 'lahar-corridor'),
    ];
    expect(summarizeEmergencyZkNodes(nodes, 'p1')).toEqual({
      protocols: 1,
      plumes: 1,
      naturalHazards: 1,
      total: 3,
    });
  });
});

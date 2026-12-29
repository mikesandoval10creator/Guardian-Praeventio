// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeType, type RiskNode, type Worker } from '../types';
import {
  Attendance,
  ATTENDANCE_ZK_SIGNAL_IDS,
  buildDailyAttendanceCsv,
  evaluateWorkerAccessFromNodes,
} from './Attendance';

const H = vi.hoisted(() => ({
  user: { uid: 'uid-sup-1' } as { uid: string } | null,
  workers: [] as Worker[],
  attendanceNodes: [] as RiskNode[],
  connectedNodesByWorkerNodeId: {} as Record<string, RiskNode[]>,
  addDoc: vi.fn(),
  addNode: vi.fn(),
  addConnection: vi.fn(),
  handleFirestoreError: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string | Record<string, unknown>) =>
      typeof fallback === 'string' ? fallback : _key,
  }),
}));

vi.mock('framer-motion', async () => {
  const ReactMod = await import('react');
  const motion = new Proxy(
    {},
    {
      get: (_target, tag: string) => ReactMod.forwardRef(
        ({ children, ...props }: React.HTMLAttributes<HTMLElement> & Record<string, unknown>, ref) => {
          const {
            initial: _initial,
            animate: _animate,
            exit: _exit,
            transition: _transition,
            layout: _layout,
            ...domProps
          } = props;
          return ReactMod.createElement(tag, { ...domProps, ref }, children);
        },
      ),
    },
  );
  return { motion, AnimatePresence: ({ children }: { children: React.ReactNode }) => children };
});

vi.mock('react-markdown', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('../components/QRScannerModal', () => ({
  QRScannerModal: () => null,
}));

vi.mock('../hooks/useFirestoreCollection', () => ({
  useFirestoreCollection: (path: string) => {
    if (path === 'nodes') {
      return { data: H.attendanceNodes, loading: false };
    }
    return { data: H.workers, loading: false };
  },
}));

vi.mock('../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({
    addNode: H.addNode,
    addConnection: H.addConnection,
    getConnectedNodes: (nodeId: string) => H.connectedNodesByWorkerNodeId[nodeId] ?? [],
  }),
}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({
    selectedProject: { id: 'p1', name: 'Faena Norte' },
  }),
}));

vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => ({ user: H.user }),
}));

vi.mock('../hooks/useOnlineStatus', () => ({
  useOnlineStatus: () => true,
}));

vi.mock('../services/geminiService', () => ({
  analyzeAttendancePatterns: vi.fn().mockResolvedValue('Análisis IA'),
}));

vi.mock('firebase/firestore', () => ({
  where: vi.fn(),
  collection: vi.fn((_db, path: string) => ({ path })),
  addDoc: H.addDoc,
  serverTimestamp: vi.fn(() => 'SERVER_TS'),
}));

vi.mock('../services/firebase', () => ({
  db: {},
  handleFirestoreError: H.handleFirestoreError,
  OperationType: { CREATE: 'create' },
}));

function makeWorker(overrides: Partial<Worker> = {}): Worker {
  return {
    id: 'w1',
    name: 'Carlos Muñoz',
    role: 'Operador de altura',
    rut: '11.111.111-1',
    status: 'active',
    nodeId: 'worker-node-1',
    requiredEPP: ['casco'],
    eppIds: ['casco'],
    ...overrides,
  } as Worker;
}

function makeNode(overrides: Partial<RiskNode> & Pick<RiskNode, 'id' | 'type' | 'title'>): RiskNode {
  return {
    description: '',
    tags: [],
    metadata: {},
    connections: [],
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  H.user = { uid: 'uid-sup-1' };
  H.workers = [makeWorker()];
  H.attendanceNodes = [];
  H.connectedNodesByWorkerNodeId = {
    'worker-node-1': [
      makeNode({
        id: 'med-1',
        type: NodeType.REPORT,
        title: 'Examen preocupacional',
        metadata: {
          canonicalKind: ATTENDANCE_ZK_SIGNAL_IDS.WORKER_MEDICAL_CLEARANCE,
          status: 'Apto',
          expirationDate: '2028-01-01T00:00:00.000Z',
        },
      }),
      makeNode({
        id: 'mt-1',
        type: NodeType.REPORT,
        title: 'Microcapacitación altura',
        metadata: {
          canonicalKind: ATTENDANCE_ZK_SIGNAL_IDS.MICROTRAINING_COMPLETED,
        },
      }),
    ],
  };
  H.addDoc.mockResolvedValue({ id: 'att-doc-1' });
  H.addNode.mockResolvedValue({ id: 'zk-node-1' });
  H.addConnection.mockResolvedValue(true);
});

describe('evaluateWorkerAccessFromNodes', () => {
  const now = new Date('2026-12-29T12:00:00.000Z');

  it('denies worker without nodeId', () => {
    const res = evaluateWorkerAccessFromNodes(makeWorker({ nodeId: undefined }), [], now);
    expect(res.passed).toBe(false);
    expect(res.blockingNodeIds).toEqual([]);
    expect(res.reasons[0]).toMatch(/Sin Node ID/);
  });

  it('grants access with canonical worker-medical-clearance and microtraining-completed', () => {
    const res = evaluateWorkerAccessFromNodes(
      makeWorker(),
      H.connectedNodesByWorkerNodeId['worker-node-1'],
      now,
    );
    expect(res).toEqual({ passed: true, reasons: [], blockingNodeIds: [] });
  });

  it('denies access when an active epp-replacement-due node is connected', () => {
    const nodes = [
      ...H.connectedNodesByWorkerNodeId['worker-node-1'],
      makeNode({
        id: 'epp-due-1',
        type: NodeType.EPP,
        title: 'Arnés vencido',
        metadata: { canonicalKind: ATTENDANCE_ZK_SIGNAL_IDS.EPP_REPLACEMENT_DUE, status: 'pendiente' },
      }),
    ];
    const res = evaluateWorkerAccessFromNodes(makeWorker(), nodes, now);
    expect(res.passed).toBe(false);
    expect(res.blockingNodeIds).toEqual(['epp-due-1']);
    expect(res.reasons).toContain('EPP vencido requiere reemplazo antes de ingresar');
  });

  it('allows access when epp-replacement-due is already replaced', () => {
    const nodes = [
      ...H.connectedNodesByWorkerNodeId['worker-node-1'],
      makeNode({
        id: 'epp-due-resolved',
        type: NodeType.EPP,
        title: 'Arnés reemplazado',
        metadata: { canonicalKind: ATTENDANCE_ZK_SIGNAL_IDS.EPP_REPLACEMENT_DUE, status: 'reemplazado' },
      }),
    ];
    const res = evaluateWorkerAccessFromNodes(makeWorker(), nodes, now);
    expect(res.passed).toBe(true);
  });

  it('denies access when latest epp-inspection has missingClasses', () => {
    const nodes = [
      ...H.connectedNodesByWorkerNodeId['worker-node-1'],
      makeNode({
        id: 'insp-old',
        type: NodeType.INSPECTION,
        title: 'Inspección previa OK',
        metadata: {
          canonicalKind: ATTENDANCE_ZK_SIGNAL_IDS.EPP_INSPECTION,
          missingClasses: '',
          timestamp: '2026-12-28T08:00:00.000Z',
        },
      }),
      makeNode({
        id: 'insp-new',
        type: NodeType.INSPECTION,
        title: 'Inspección reciente',
        metadata: {
          canonicalKind: ATTENDANCE_ZK_SIGNAL_IDS.EPP_INSPECTION,
          missingClasses: 'casco,lentes',
          timestamp: '2026-12-29T08:00:00.000Z',
        },
      }),
    ];
    const res = evaluateWorkerAccessFromNodes(makeWorker(), nodes, now);
    expect(res.passed).toBe(false);
    expect(res.blockingNodeIds).toEqual(['insp-new']);
    expect(res.reasons).toContain('Última inspección de EPP registró elementos faltantes');
  });
});

describe('buildDailyAttendanceCsv', () => {
  it('filters to todayIsoDate and escapes quotes', () => {
    const csv = buildDailyAttendanceCsv(
      [
        makeNode({
          id: 'a1',
          type: NodeType.ATTENDANCE,
          title: 'Ingreso',
          metadata: { workerId: 'w1', type: 'Check-In', timestamp: '2026-12-29T09:00:00.000Z' },
        }),
        makeNode({
          id: 'a2',
          type: NodeType.ATTENDANCE,
          title: 'Ayer',
          metadata: { workerId: 'w1', type: 'Check-In', timestamp: '2026-12-28T09:00:00.000Z' },
        }),
      ],
      [makeWorker({ name: 'Ana "A" Soto', role: 'Soldador' })],
      '2026-12-29',
    );
    expect(csv).toContain('"Ana ""A"" Soto"');
    expect(csv).toContain('"Check-In"');
    expect(csv.split('\n')).toHaveLength(2);
  });
});

describe('<Attendance />', () => {
  it('blocks check-in and check-out when user.uid is missing (no empty recordedBy)', async () => {
    H.user = null;
    render(<Attendance />);
    fireEvent.click(screen.getByText('Validar Ingreso'));
    expect(await screen.findByText(/Sesión no autenticada/)).toBeInTheDocument();
    expect(H.addDoc).not.toHaveBeenCalled();
    expect(H.addNode).not.toHaveBeenCalled();

    H.attendanceNodes = [
      makeNode({
        id: 'att-prev',
        type: NodeType.ATTENDANCE,
        title: 'Ingreso',
        metadata: { workerId: 'w1', type: 'Check-In', timestamp: '2026-12-29T07:00:00.000Z' },
      }),
    ];
    render(<Attendance />);
    fireEvent.click(screen.getByText('Salida'));
    expect(H.addDoc).not.toHaveBeenCalled();
  });

  it('records check-in with user.uid and links worker -> attendance via assigned_to', async () => {
    H.addNode.mockResolvedValueOnce({ id: 'zk-att-1' });
    render(<Attendance />);
    fireEvent.click(screen.getByText('Validar Ingreso'));

    await waitFor(() => {
      expect(H.addDoc).toHaveBeenCalledWith(
        expect.objectContaining({ path: 'projects/p1/attendance' }),
        expect.objectContaining({
          workerId: 'w1',
          type: 'Check-In',
          recordedBy: 'uid-sup-1',
        }),
      );
      expect(H.addConnection).toHaveBeenCalledWith('worker-node-1', 'zk-att-1', 'assigned_to');
    });
  });

  it('denies check-in on active epp-replacement-due and links causes edge', async () => {
    H.connectedNodesByWorkerNodeId['worker-node-1'] = [
      ...H.connectedNodesByWorkerNodeId['worker-node-1'],
      makeNode({
        id: 'epp-due-1',
        type: NodeType.EPP,
        title: 'Casco vencido',
        metadata: { canonicalKind: ATTENDANCE_ZK_SIGNAL_IDS.EPP_REPLACEMENT_DUE, status: 'pendiente' },
      }),
    ];
    H.addNode.mockResolvedValueOnce({ id: 'zk-deny-1' });

    render(<Attendance />);
    fireEvent.click(screen.getByText('Validar Ingreso'));

    await waitFor(() => {
      expect(H.addDoc).not.toHaveBeenCalled();
      expect(H.addNode).toHaveBeenCalledWith(
        expect.objectContaining({
          type: NodeType.INCIDENT,
          metadata: expect.objectContaining({
            type: 'Access-Denied',
            blockingNodeIds: ['epp-due-1'],
          }),
        }),
      );
      expect(H.addConnection).toHaveBeenCalledWith('epp-due-1', 'zk-deny-1', 'causes');
    });
    expect(screen.getAllByText('Acceso Denegado').length).toBeGreaterThan(0);
  });

  it('filters workers by name or role', () => {
    H.workers = [
      makeWorker({ id: 'w1', name: 'Carlos Muñoz', role: 'Operador' }),
      makeWorker({ id: 'w2', name: 'Elena Díaz', role: 'Eléctrico' }),
    ];
    render(<Attendance />);
    fireEvent.change(screen.getByPlaceholderText('Buscar trabajador...'), {
      target: { value: 'elena' },
    });
    expect(screen.queryByText('Carlos Muñoz')).not.toBeInTheDocument();
    expect(screen.getByText('Elena Díaz')).toBeInTheDocument();
  });
});

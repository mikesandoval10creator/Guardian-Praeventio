// @vitest-environment jsdom
//
// P132-04 + P132-02 + P132-03 tests for `<DEAZones />` and `computeDeaStatus`:
//   1. P132-04: project switch with read error hides stale cards and never shows
//      "Sin DEAs registrados"; real empty state; cache/pending chip; cross-project guard.
//   2. P132-02: computeDeaStatus respects `criticalOverride` and treats newly
//      registered DEAs without inspection (`lastCheck: ''`) as 'critical';
//      registration writes `lastCheck: ''`; failed/passed inspections toggle `criticalOverride`.
//   3. P132-03: inspection save uses atomic `writeBatch` (history + master in one
//      commit, no loose `setDoc`), keeps modal open on commit error, and reuses
//      the same inspection id on retry (rotates on modal reopen/DEA change).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { DEAZones, guardDeaProjectMatch } from './DEAZones';
import { computeDeaStatus, type Dea } from '../services/dea/deaService';

const H = vi.hoisted(() => ({
  selectedProject: { id: 'proj-A', name: 'Faena A' } as { id: string; name: string } | null,
  collectionState: {
    data: [] as Dea[],
    loading: false,
    error: null as Error | null,
    fromCache: false,
    hasPendingWrites: false,
  },
  setDoc: vi.fn(async (..._args: unknown[]) => undefined),
  batchSet: vi.fn((..._args: unknown[]) => undefined),
  batchCommit: vi.fn(async () => undefined),
  idCounter: 0,
}));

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

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: H.selectedProject }),
}));

vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => ({ user: { uid: 'u-1', displayName: 'Inspector', email: 'i@test.cl' } }),
}));

vi.mock('../hooks/useFirestoreCollection', () => ({
  useFirestoreCollection: () => H.collectionState,
}));

vi.mock('firebase/firestore', () => ({
  doc: (_db: unknown, path: string) => ({ path }),
  setDoc: (...args: unknown[]) => H.setDoc(...args),
  writeBatch: () => ({
    set: (...args: unknown[]) => H.batchSet(...args),
    commit: () => H.batchCommit(),
  }),
  serverTimestamp: () => 'SERVER_TS',
}));

vi.mock('../services/firebase', () => ({
  db: {},
}));

vi.mock('../utils/randomId', () => ({
  randomId: () => `rid_${++H.idCounter}`,
}));

vi.mock('../components/emergency/NearestDeaFinder', () => ({
  NearestDeaFinder: () => null,
}));

vi.mock('../utils/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const DEA_A: Dea = {
  id: 'dea-a1',
  location: 'Portería Faena A',
  description: 'Muro norte',
  batteryExpiry: '2028-01-01',
  padsExpiry: '2028-01-01',
  lastCheck: '2026-12-01',
  assignedToUid: 'u-1',
  assignedToName: 'Inspector',
  createdAt: '2026-01-01T00:00:00.000Z',
  createdBy: 'u-1',
};

beforeEach(() => {
  H.idCounter = 0;
  H.selectedProject = { id: 'proj-A', name: 'Faena A' };
  H.collectionState = {
    data: [],
    loading: false,
    error: null,
    fromCache: false,
    hasPendingWrites: false,
  };
  H.setDoc.mockReset().mockResolvedValue(undefined);
  H.batchSet.mockReset();
  H.batchCommit.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

describe('<DEAZones /> — P132-04 project isolation, cache & error states', () => {
  it('on project switch with Firestore error, hides stale cards from A, shows humanized error, and does NOT show "Sin DEAs registrados"', () => {
    H.collectionState = {
      data: [DEA_A],
      loading: false,
      error: null,
      fromCache: false,
      hasPendingWrites: false,
    };

    const { rerender } = render(<DEAZones />);
    expect(screen.getByText('Portería Faena A')).toBeInTheDocument();

    H.selectedProject = { id: 'proj-B', name: 'Faena B' };
    H.collectionState = {
      data: [DEA_A],
      loading: false,
      error: new Error('Missing or insufficient permissions.'),
      fromCache: false,
      hasPendingWrites: false,
    };
    rerender(<DEAZones />);

    expect(screen.queryByText('Portería Faena A')).toBeNull();
    expect(screen.queryByText('Sin DEAs registrados')).toBeNull();
    const errBox = screen.getByTestId('dea-zones-load-error');
    expect(errBox).toBeInTheDocument();
    expect(errBox.textContent).not.toContain('Missing or insufficient permissions.');
    expect(errBox.textContent).toMatch(/permiso/i);
  });

  it('shows "Sin DEAs registrados" when list is genuinely empty and there is no error', () => {
    H.collectionState = {
      data: [],
      loading: false,
      error: null,
      fromCache: false,
      hasPendingWrites: false,
    };

    render(<DEAZones />);
    expect(screen.getByText('Sin DEAs registrados')).toBeInTheDocument();
    expect(screen.queryByTestId('dea-zones-load-error')).toBeNull();
  });

  it('renders a visible status chip when fromCache or hasPendingWrites is true', () => {
    H.collectionState = {
      data: [DEA_A],
      loading: false,
      error: null,
      fromCache: true,
      hasPendingWrites: false,
    };

    const { rerender } = render(<DEAZones />);
    const cacheChip = screen.getByTestId('dea-zones-cache-chip');
    expect(cacheChip.textContent).toMatch(/caché local/i);

    H.collectionState = {
      data: [DEA_A],
      loading: false,
      error: null,
      fromCache: true,
      hasPendingWrites: true,
    };
    rerender(<DEAZones />);
    expect(screen.getByTestId('dea-zones-cache-chip').textContent).toMatch(/pendientes de sincronizar/i);
  });

  it('closes checklist modal on project switch and guardDeaProjectMatch blocks cross-project writes', () => {
    H.collectionState = {
      data: [DEA_A],
      loading: false,
      error: null,
      fromCache: false,
      hasPendingWrites: false,
    };

    const { rerender } = render(<DEAZones />);
    fireEvent.click(screen.getByText('Realizar Inspección'));
    expect(screen.getByText('Inspección Mensual DEA')).toBeInTheDocument();

    H.selectedProject = { id: 'proj-B', name: 'Faena B' };
    H.collectionState = {
      data: [],
      loading: false,
      error: null,
      fromCache: false,
      hasPendingWrites: false,
    };
    rerender(<DEAZones />);

    expect(screen.queryByText('Inspección Mensual DEA')).toBeNull();
    expect(H.setDoc).not.toHaveBeenCalled();
    expect(H.batchCommit).not.toHaveBeenCalled();

    expect(guardDeaProjectMatch('proj-A', 'proj-B')).toMatch(/proyecto activo cambió/i);
    expect(guardDeaProjectMatch('proj-A', 'proj-A')).toBeNull();
  });
});

describe('<DEAZones /> & computeDeaStatus — P132-02 inspection & criticalOverride honesty', () => {
  it('computeDeaStatus returns critical when criticalOverride=true even with valid future dates, and operational when false', () => {
    const now = '2026-12-21T12:00:00.000Z';
    expect(
      computeDeaStatus(
        {
          batteryExpiry: '2028-01-01',
          padsExpiry: '2028-01-01',
          lastCheck: '2026-12-20',
          criticalOverride: true,
        },
        now,
      ),
    ).toBe('critical');

    expect(
      computeDeaStatus(
        {
          batteryExpiry: '2028-01-01',
          padsExpiry: '2028-01-01',
          lastCheck: '2026-12-20',
          criticalOverride: false,
        },
        now,
      ),
    ).toBe('operational');
  });

  it('computeDeaStatus treats a newly registered DEA without inspection (lastCheck: "") as critical (never operational)', () => {
    const now = '2026-12-21T12:00:00.000Z';
    expect(
      computeDeaStatus(
        {
          batteryExpiry: '2028-01-01',
          padsExpiry: '2028-01-01',
          lastCheck: '',
        },
        now,
      ),
    ).toBe('critical');
  });

  it('registering a new DEA persists lastCheck="" (no fabricated inspection) and shows uninspected DEA as critical', async () => {
    H.collectionState = {
      data: [{ ...DEA_A, lastCheck: '' }],
      loading: false,
      error: null,
      fromCache: false,
      hasPendingWrites: false,
    };

    const { container } = render(<DEAZones />);
    expect(screen.getByText('Sin inspección registrada')).toBeInTheDocument();
    expect(screen.getByTestId('dea-zones-stat-operational').textContent).toContain('0');
    expect(screen.getByTestId('dea-zones-stat-critical').textContent).toContain('1');

    fireEvent.click(screen.getByText('Registrar Nuevo DEA'));
    fireEvent.change(screen.getByPlaceholderText('Recepción Principal'), {
      target: { value: 'Bodega Sur' },
    });
    fireEvent.change(container.querySelectorAll('input[type="date"]')[0], {
      target: { value: '2028-06-01' },
    });
    fireEvent.change(container.querySelectorAll('input[type="date"]')[1], {
      target: { value: '2028-06-01' },
    });
    fireEvent.change(screen.getByPlaceholderText('Nombre del responsable'), {
      target: { value: 'Ana Soto' },
    });
    fireEvent.click(screen.getByText('Registrar DEA'));

    await waitFor(() => expect(H.setDoc).toHaveBeenCalledTimes(1));
    const savedDoc = H.setDoc.mock.calls[0][1] as Dea;
    expect(savedDoc.lastCheck).toBe('');
    expect(computeDeaStatus(savedDoc, '2026-12-21T12:00:00.000Z')).toBe('critical');
  });

  it('failed inspection writes criticalOverride:true and complete inspection writes criticalOverride:false atomically', async () => {
    H.collectionState = {
      data: [{ ...DEA_A, criticalOverride: true }],
      loading: false,
      error: null,
      fromCache: false,
      hasPendingWrites: false,
    };

    render(<DEAZones />);
    expect(screen.getByTestId('dea-zones-stat-critical').textContent).toContain('1');
    expect(screen.getByTestId('dea-zones-stat-operational').textContent).toContain('0');

    // Submit incomplete checklist (0 items checked) → criticalOverride: true via batch.
    fireEvent.click(screen.getByText('Realizar Inspección'));
    fireEvent.click(screen.getByText('Guardar Inspección'));

    await waitFor(() => expect(H.batchCommit).toHaveBeenCalledTimes(1));
    expect(H.setDoc).not.toHaveBeenCalled();
    expect(H.batchSet).toHaveBeenCalledTimes(2);
    expect(H.batchSet.mock.calls[1][1]).toMatchObject({ criticalOverride: true });

    // Submit complete checklist (all 5 checked) → criticalOverride: false via batch.
    H.batchSet.mockClear();
    H.batchCommit.mockClear();
    fireEvent.click(screen.getByText('Realizar Inspección'));
    for (let i = 0; i < 5; i += 1) {
      const boxes = screen.getAllByRole('checkbox');
      fireEvent.click(boxes[i]);
    }
    fireEvent.click(screen.getByText('Guardar Inspección'));

    await waitFor(() => expect(H.batchCommit).toHaveBeenCalledTimes(1));
    expect(H.batchSet).toHaveBeenCalledTimes(2);
    expect(H.batchSet.mock.calls[1][1]).toMatchObject({ criticalOverride: false });
  });
});

describe('<DEAZones /> — P132-03 atomic writeBatch & idempotent retry', () => {
  it('on batch.commit() failure: shows error, keeps modal open, performs no direct setDoc, and reuses the exact same inspection id on retry', async () => {
    H.collectionState = {
      data: [DEA_A],
      loading: false,
      error: null,
      fromCache: false,
      hasPendingWrites: false,
    };
    H.batchCommit
      .mockRejectedValueOnce(new Error('network_unavailable'))
      .mockResolvedValueOnce(undefined);

    render(<DEAZones />);
    fireEvent.click(screen.getByText('Realizar Inspección'));
    fireEvent.click(screen.getByText('Guardar Inspección'));

    // First attempt fails → modal stays open with alert.
    await waitFor(() => expect(H.batchCommit).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByText('Inspección Mensual DEA')).toBeInTheDocument();
    expect(H.setDoc).not.toHaveBeenCalled();

    const firstInspectionPath = (H.batchSet.mock.calls[0][0] as { path: string }).path;
    const firstInspectionDoc = H.batchSet.mock.calls[0][1] as { id: string };
    expect(firstInspectionDoc.id).toBe('ins-rid_1');

    // Retry same DEA + checklist → MUST reuse the exact same inspection id.
    fireEvent.click(screen.getByText('Guardar Inspección'));
    await waitFor(() => expect(H.batchCommit).toHaveBeenCalledTimes(2));

    const retryInspectionPath = (H.batchSet.mock.calls[2][0] as { path: string }).path;
    const retryInspectionDoc = H.batchSet.mock.calls[2][1] as { id: string };
    expect(retryInspectionDoc.id).toBe(firstInspectionDoc.id);
    expect(retryInspectionPath).toBe(firstInspectionPath);

    // After success, modal closes.
    await waitFor(() => expect(screen.queryByText('Inspección Mensual DEA')).toBeNull());

    // Reopening the modal for a new inspection mints a fresh id.
    fireEvent.click(screen.getByText('Realizar Inspección'));
    fireEvent.click(screen.getByText('Guardar Inspección'));
    await waitFor(() => expect(H.batchCommit).toHaveBeenCalledTimes(3));
    const nextInspectionDoc = H.batchSet.mock.calls[4][1] as { id: string };
    expect(nextInspectionDoc.id).toBe('ins-rid_2');
    expect(nextInspectionDoc.id).not.toBe(firstInspectionDoc.id);
  });
});

// @vitest-environment jsdom
//
// P132-04 tests for `<DEAZones />`:
//   1. Project switch with Firestore read error never shows stale cards from A
//      nor "Sin DEAs registrados"; shows humanized error alert.
//   2. Real empty state (`[]` without error) shows "Sin DEAs registrados".
//   3. `fromCache` / `hasPendingWrites` renders visible status chip.
//   4. Project switch closes open checklist modal and cross-project guard
//      prevents `setDoc` when `originProjectId !== activeProjectId`.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { DEAZones, guardDeaProjectMatch } from './DEAZones';
import type { Dea } from '../services/dea/deaService';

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
  serverTimestamp: () => 'SERVER_TS',
}));

vi.mock('../services/firebase', () => ({
  db: {},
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
  H.selectedProject = { id: 'proj-A', name: 'Faena A' };
  H.collectionState = {
    data: [],
    loading: false,
    error: null,
    fromCache: false,
    hasPendingWrites: false,
  };
  H.setDoc.mockReset().mockResolvedValue(undefined);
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

    // Switch to proj-B where the subscription fails while hook still holds stale data from A.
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

    // Switching project closes the modal so DEA from A cannot be inspected under B.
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

    // Direct guard check: proj-A vs proj-B returns an error message; matching returns null.
    expect(guardDeaProjectMatch('proj-A', 'proj-B')).toMatch(/proyecto activo cambió/i);
    expect(guardDeaProjectMatch('proj-A', 'proj-A')).toBeNull();
  });
});

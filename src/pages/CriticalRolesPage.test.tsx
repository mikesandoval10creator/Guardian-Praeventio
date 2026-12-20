// @vitest-environment jsdom
//
// Audit-P14 (ticket 439aa66d-73fe-810c-8ac6-db6cbebc08bd):
// CriticalRolesPage unit + component tests:
//   - workerToProfile NEVER maps requiredEPP into activeDocuments
//   - status normalization handles 'active'/'activo'/'Activo'/'activa' and undefined
//   - Firestore error renders role="alert" without false zero coverage
//   - missing project industry surfaces an honest fallback notice
//   - empty state when no project is selected + reloads when project changes

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import {
  buildRoleCoverage,
  findRoleByCode,
} from '../services/criticalRoles/criticalRolesMap';
import type { Worker } from '../types';

const mocks = vi.hoisted(() => ({
  selectedProject: {
    id: 'proj-cr-1',
    name: 'Faena Minera',
    industry: 'mining',
  } as { id: string; name: string; industry?: string } | null,
  isOnline: true,
  workers: [] as Worker[],
  loading: false,
  error: null as Error | null,
  collectionPaths: [] as Array<string | null | undefined>,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : key),
  }),
}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: mocks.selectedProject }),
}));

vi.mock('../hooks/useOnlineStatus', () => ({
  useOnlineStatus: () => mocks.isOnline,
}));

vi.mock('../hooks/useFirestoreCollection', () => ({
  useFirestoreCollection: (path: string | null | undefined) => {
    mocks.collectionPaths.push(path);
    return {
      data: mocks.workers,
      loading: mocks.loading,
      error: mocks.error,
      fromCache: false,
      hasPendingWrites: false,
    };
  },
}));

import {
  CriticalRolesPage,
  isWorkerStatusActive,
  workerToProfile,
} from './CriticalRolesPage';

function makeWorker(overrides: Partial<Worker> = {}): Worker {
  return {
    id: 'w-1',
    name: 'Juan Operador',
    role: 'Operador',
    status: 'active',
    certifications: [],
    requiredEPP: [],
    ...overrides,
  } as Worker;
}

describe('CriticalRolesPage — workerToProfile & status normalization', () => {
  it('NEVER maps requiredEPP as activeDocuments (worker with requiredEPP=["licencia_grua"] is NOT titular)', () => {
    const gruaRole = findRoleByCode('grua_operator')!;
    const worker = makeWorker({
      id: 'w-epp',
      status: 'active',
      certifications: ['grua_operator_curso', 'altura_R1'],
      requiredEPP: ['licencia_grua', 'examen_psicotecnico'],
    });

    const profile = workerToProfile(worker);
    expect(profile.activeDocuments).toEqual([]);

    const coverage = buildRoleCoverage(gruaRole, [profile]);
    expect(coverage.titulars).toHaveLength(0);
    // Has required trainings, missing verified documents → sustituto, never titular.
    expect(coverage.substitutes).toHaveLength(1);
  });

  it('normalizes legacy Spanish/English active status values case-insensitively and treats undefined as inactive', () => {
    expect(isWorkerStatusActive('active')).toBe(true);
    expect(isWorkerStatusActive('activo')).toBe(true);
    expect(isWorkerStatusActive('Activo')).toBe(true);
    expect(isWorkerStatusActive('ACTIVA')).toBe(true);
    expect(isWorkerStatusActive(undefined)).toBe(false);
    expect(isWorkerStatusActive('')).toBe(false);
    expect(isWorkerStatusActive('inactive')).toBe(false);

    expect(workerToProfile(makeWorker({ status: 'activo' as Worker['status'] })).isActive).toBe(true);
    expect(workerToProfile(makeWorker({ status: undefined as unknown as Worker['status'] })).isActive).toBe(false);
  });
});

describe('<CriticalRolesPage /> — Audit-P14 states', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.selectedProject = { id: 'proj-cr-1', name: 'Faena Minera', industry: 'mining' };
    mocks.isOnline = true;
    mocks.workers = [];
    mocks.loading = false;
    mocks.error = null;
    mocks.collectionPaths = [];
  });

  afterEach(() => {
    cleanup();
  });

  it('renders empty state when no project is selected', () => {
    mocks.selectedProject = null;
    render(<CriticalRolesPage />);
    expect(screen.getByTestId('critical-roles-page-empty')).toBeInTheDocument();
  });

  it('renders role="alert" on Firestore error and does NOT render coverage cards or no-roles empty state', () => {
    mocks.error = new Error('permission-denied');
    render(<CriticalRolesPage />);

    expect(screen.getByTestId('critical-roles-error')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.queryByTestId('role-coverage-grua_operator')).toBeNull();
    expect(screen.queryByText(/No hay roles críticos definidos/i)).toBeNull();
  });

  it('shows honest fallback notice when selectedProject.industry is missing', () => {
    mocks.selectedProject = { id: 'proj-no-ind', name: 'Faena Sin Industria' };
    render(<CriticalRolesPage />);

    expect(screen.getByTestId('critical-roles-industry-fallback')).toBeInTheDocument();
    expect(screen.getByTestId('role-coverage-grua_operator')).toBeInTheDocument();
  });

  it('switches Firestore workers path when selectedProject changes', () => {
    const { rerender } = render(<CriticalRolesPage />);
    expect(mocks.collectionPaths).toContain('projects/proj-cr-1/workers');

    mocks.selectedProject = { id: 'proj-cr-2', name: 'Faena Logística', industry: 'logistics' };
    rerender(<CriticalRolesPage />);
    expect(mocks.collectionPaths).toContain('projects/proj-cr-2/workers');
  });
});

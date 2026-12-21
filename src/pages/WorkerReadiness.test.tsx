// @vitest-environment jsdom
//
// Praeventio Guard — Fase F.16 + P80-01 page wrapper tests for `<WorkerReadiness />`.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { WorkerReadiness } from './WorkerReadiness';
import type { ReadinessReport } from '../services/workerReadiness/readinessScore';
import type { WorkerReadinessResponse } from '../hooks/useWorkerReadiness';

type ReadinessDataWithQuality = Omit<WorkerReadinessResponse, 'dataQuality'> & {
  dataQuality?: {
    status: 'complete' | 'degraded';
    degradedSources: string[];
  };
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (
      _k: string,
      fallback?: string | Record<string, unknown>,
      opts?: Record<string, unknown>,
    ) => {
      if (typeof fallback === 'string') {
        if (opts && typeof opts === 'object') {
          let out = fallback;
          for (const [key, val] of Object.entries(opts)) {
            out = out.replace(`{{${key}}}`, String(val));
          }
          return out;
        }
        return fallback;
      }
      return _k;
    },
  }),
}));

let mockSelectedProject: { id: string; name: string } | null = null;
let mockIsOnline = true;
let mockWorkers: Array<{
  id: string;
  name?: string;
  email?: string;
  role?: string;
  status?: 'active' | 'inactive';
}> = [];
let mockWorkersLoading = false;
let mockWorkersError: Error | null = null;
let mockTasks: Array<{
  id: string;
  title?: string;
  projectId?: string;
}> = [];
let mockTasksLoading = false;
let mockTasksError: Error | null = null;
let mockReadiness: {
  data: ReadinessDataWithQuality | null;
  loading: boolean;
  error: Error | null;
  refetch?: () => void;
};

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: mockSelectedProject }),
}));
vi.mock('../hooks/useOnlineStatus', () => ({
  useOnlineStatus: () => mockIsOnline,
}));
vi.mock('../hooks/useFirestoreCollection', () => ({
  useFirestoreCollection: (path: string | null) => {
    if (path && path.endsWith('/workers')) {
      return { data: mockWorkers, loading: mockWorkersLoading, error: mockWorkersError };
    }
    return { data: mockTasks, loading: mockTasksLoading, error: mockTasksError };
  },
}));
vi.mock('../hooks/useWorkerReadiness', () => ({
  useWorkerReadiness: (
    _pid: string | null,
    workerUid: string | null,
  ): {
    data: ReadinessDataWithQuality | null;
    loading: boolean;
    error: Error | null;
    refetch?: () => void;
  } => {
    if (!workerUid) return { data: null, loading: false, error: null };
    return mockReadiness;
  },
}));

function makeReport(overrides: Partial<ReadinessReport> = {}): ReadinessReport {
  return {
    workerUid: 'w-1',
    taskCategory: 'altura',
    score: 92,
    level: 'ready',
    gaps: [],
    recommendations: [],
    subScores: {
      trainings: 25,
      epp: 20,
      medical: 15,
      documents: 10,
      experience: 15,
      fatigue: 15,
    },
    ...overrides,
  };
}

beforeEach(() => {
  mockSelectedProject = null;
  mockIsOnline = true;
  mockWorkers = [];
  mockWorkersLoading = false;
  mockWorkersError = null;
  mockTasks = [];
  mockTasksLoading = false;
  mockTasksError = null;
  mockReadiness = { data: null, loading: false, error: null };
});

describe('<WorkerReadiness /> page wrapper (Fase F.16)', () => {
  it('renderiza empty-state cuando no hay proyecto', () => {
    mockSelectedProject = null;
    render(<WorkerReadiness />);
    expect(screen.getByTestId('worker-readiness-page-empty')).toBeInTheDocument();
    expect(screen.getByText(/selecciona un proyecto/i)).toBeInTheDocument();
  });

  it('renderiza empty-state cuando no hay trabajador seleccionado', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockWorkers = [
      { id: 'w-1', name: 'Juan Pérez', role: 'electricista' },
    ];
    render(<WorkerReadiness />);
    expect(screen.getByTestId('worker-readiness-page')).toBeInTheDocument();
    expect(screen.getByTestId('worker-readiness-empty')).toBeInTheDocument();
  });

  it('renderiza loading mientras el hook trae datos', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockWorkers = [{ id: 'w-1', name: 'Juan Pérez' }];
    mockReadiness = { data: null, loading: true, error: null };

    render(<WorkerReadiness />);
    fireEvent.change(screen.getByTestId('worker-readiness-select'), {
      target: { value: 'w-1' },
    });
    expect(screen.getByTestId('worker-readiness-loading')).toBeInTheDocument();
  });

  it('muestra error con el mensaje del hook', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockWorkers = [{ id: 'w-1', name: 'Juan Pérez' }];
    mockReadiness = {
      data: null,
      loading: false,
      error: new Error('Network down'),
    };

    render(<WorkerReadiness />);
    fireEvent.change(screen.getByTestId('worker-readiness-select'), {
      target: { value: 'w-1' },
    });
    expect(screen.getByTestId('worker-readiness-error')).toBeInTheDocument();
    expect(screen.getByText(/conectar con el servidor/i)).toBeInTheDocument();
  });

  it('muestra datos incompletos cuando una fuente no pudo verificarse, aunque el score sea alto', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockWorkers = [{ id: 'w-1', name: 'Juan Pérez' }];
    mockReadiness = {
      data: {
        report: makeReport({ score: 92, level: 'ready' }),
        dataQuality: { status: 'degraded', degradedSources: ['trainings', 'incidents'] },
      },
      loading: false,
      error: null,
    };

    render(<WorkerReadiness />);
    fireEvent.change(screen.getByTestId('worker-readiness-select'), {
      target: { value: 'w-1' },
    });

    expect(screen.getByTestId('worker-readiness-degraded')).toBeInTheDocument();
    expect(screen.getByTestId('worker-readiness-degraded')).toHaveTextContent(/datos incompletos/i);
    expect(screen.getByTestId('worker-readiness-degraded')).toHaveTextContent(/capacitaciones/i);
    expect(screen.getByTestId('worker-readiness-level')).toHaveTextContent(/datos incompletos/i);
    expect(screen.getByTestId('worker-readiness-level')).not.toHaveTextContent(/^Preparado$/i);
  });

  it('renderiza score alto: muestra valor, nivel y barras, SIN banner de atención', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockWorkers = [{ id: 'w-1', name: 'Juan Pérez' }];
    mockReadiness = {
      data: { report: makeReport({ score: 92, level: 'ready' }) },
      loading: false,
      error: null,
    };

    render(<WorkerReadiness />);
    fireEvent.change(screen.getByTestId('worker-readiness-select'), {
      target: { value: 'w-1' },
    });

    expect(screen.getByTestId('worker-readiness-report')).toBeInTheDocument();
    expect(screen.getByTestId('worker-readiness-score-value')).toHaveTextContent('92');
    expect(screen.getByTestId('worker-readiness-level')).toHaveTextContent(/Preparado/i);
    expect(screen.getByTestId('worker-readiness-bar-training')).toBeInTheDocument();
    expect(screen.getByTestId('worker-readiness-bar-epp')).toBeInTheDocument();
    expect(screen.getByTestId('worker-readiness-bar-fatigue')).toBeInTheDocument();
    expect(screen.getByTestId('worker-readiness-bar-history')).toBeInTheDocument();
    expect(screen.queryByTestId('worker-readiness-attention-banner')).not.toBeInTheDocument();
  });

  it('renderiza score bajo: muestra banner ámbar (no-bloqueante) Y la lista de brechas', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockWorkers = [{ id: 'w-1', name: 'Juan Pérez' }];
    mockReadiness = {
      data: {
        report: makeReport({
          score: 42,
          level: 'major_gaps',
          gaps: [
            {
              kind: 'medical_aptitude',
              description: 'Aptitud médica EXPIRADA — agendar examen ocupacional.',
              weight: 12,
              recommendation: 'Agendar examen ocupacional inmediatamente.',
            },
            {
              kind: 'fatigue',
              description: 'Fatiga alta — riesgo aumentado.',
              weight: 12,
              recommendation: 'Reasignar a tarea menos exigente.',
            },
          ],
          recommendations: [
            'Agendar examen ocupacional inmediatamente.',
            'Reasignar a tarea menos exigente.',
          ],
          subScores: {
            trainings: 25,
            epp: 20,
            medical: 3,
            documents: 10,
            experience: 12,
            fatigue: 3,
          },
        }),
      },
      loading: false,
      error: null,
    };

    render(<WorkerReadiness />);
    fireEvent.change(screen.getByTestId('worker-readiness-select'), {
      target: { value: 'w-1' },
    });

    const banner = screen.getByTestId('worker-readiness-attention-banner');
    expect(banner).toBeInTheDocument();
    expect(banner).toHaveTextContent(/Requiere atención del supervisor/i);
    expect(banner).toHaveTextContent(/no bloquea/i);

    const blockers = screen.getByTestId('worker-readiness-blockers');
    expect(blockers).toBeInTheDocument();
    expect(blockers).toHaveTextContent(/Aptitud médica EXPIRADA/i);
    expect(blockers).toHaveTextContent(/Fatiga alta/i);

    const recs = screen.getByTestId('worker-readiness-recommendations');
    expect(recs).toBeInTheDocument();
    expect(recs).toHaveTextContent(/Agendar examen ocupacional/i);
  });
});

describe('<WorkerReadiness /> — P80-01 project switch, loading/error states & inactive context', () => {
  it('resets selectedWorkerUid, selectedTaskId and search query when switching projects', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockWorkers = [{ id: 'w-1', name: 'Juan Pérez', role: 'Soldador' }];
    mockTasks = [{ id: 't-1', title: 'Soldadura nivel 2', projectId: 'p-1' }];
    mockReadiness = {
      data: { report: makeReport({ score: 88, level: 'ready' }) },
      loading: false,
      error: null,
    };

    const { rerender } = render(<WorkerReadiness />);
    fireEvent.change(screen.getByTestId('worker-readiness-search'), {
      target: { value: 'Juan' },
    });
    fireEvent.change(screen.getByTestId('worker-readiness-select'), {
      target: { value: 'w-1' },
    });
    fireEvent.change(screen.getByTestId('worker-readiness-task-select'), {
      target: { value: 't-1' },
    });
    expect(screen.getByTestId('worker-readiness-report')).toBeInTheDocument();

    // Switch to project p-2 → selection and search clear cleanly.
    mockSelectedProject = { id: 'p-2', name: 'Faena Sur' };
    mockWorkers = [{ id: 'w-2', name: 'María López', role: 'Operadora' }];
    mockTasks = [];
    rerender(<WorkerReadiness />);

    expect((screen.getByTestId('worker-readiness-search') as HTMLInputElement).value).toBe('');
    expect((screen.getByTestId('worker-readiness-select') as HTMLSelectElement).value).toBe('');
    expect((screen.getByTestId('worker-readiness-task-select') as HTMLSelectElement).value).toBe('');
    expect(screen.getByTestId('worker-readiness-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('worker-readiness-report')).toBeNull();
  });

  it('surfaces loading placeholders and role="alert" errors for workers and tasks without stale options', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockWorkers = [{ id: 'w-stale', name: 'Stale Worker' }];
    mockWorkersLoading = true;
    mockTasksLoading = true;

    const { rerender } = render(<WorkerReadiness />);
    expect(screen.getByTestId('worker-readiness-select').textContent).toContain('Cargando trabajadores');
    expect(screen.getByTestId('worker-readiness-select').textContent).not.toContain('Stale Worker');
    expect(screen.getByTestId('worker-readiness-task-select').textContent).toContain('Cargando tareas');

    mockWorkersLoading = false;
    mockTasksLoading = false;
    mockWorkersError = new Error('Missing or insufficient permissions.');
    mockTasksError = new Error('Failed to fetch');
    rerender(<WorkerReadiness />);

    const wErr = screen.getByTestId('worker-readiness-workers-error');
    const tErr = screen.getByTestId('worker-readiness-tasks-error');
    expect(wErr.getAttribute('role')).toBe('alert');
    expect(tErr.getAttribute('role')).toBe('alert');
    expect(wErr.textContent).not.toContain('Missing or insufficient permissions.');
    expect(screen.getByTestId('worker-readiness-select').textContent).not.toContain('Stale Worker');
  });

  it('shows "· inactivo" context on inactive workers without blocking readiness report calculation', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockWorkers = [
      { id: 'w-inact', name: 'Carlos Ruiz', role: 'Rigger', status: 'inactive' },
    ];
    mockReadiness = {
      data: {
        report: makeReport({ workerUid: 'w-inact', score: 85, level: 'ready' }),
        dataQuality: { status: 'degraded', degradedSources: ['task_foreign'] },
      },
      loading: false,
      error: null,
    };

    render(<WorkerReadiness />);
    const select = screen.getByTestId('worker-readiness-select');
    expect(select.textContent).toContain('Carlos Ruiz · Rigger · inactivo');

    fireEvent.change(select, { target: { value: 'w-inact' } });
    expect(screen.getByTestId('worker-readiness-report')).toBeInTheDocument();
    expect(screen.getByTestId('worker-readiness-degraded').textContent).toContain('tarea de otro proyecto');
  });
});

// @vitest-environment jsdom
//
// Praeventio Guard — Fase F.21 page wrapper tests.
//
// Smoke tests for `<PreShiftRisk />`:
//   1. Empty state when no project is selected.
//   2. Loading state from the hook.
//   3. Renders score + level + recommendations when data arrives.
//   4. Error surfaces in the UI.
//   5. Offline chip when isOnline=false.
//   6. P56-03: local calendar date + shift selectors forwarded to `usePreShiftRisk`.
//
// The page mocks `usePreShiftRisk`, `useProject`, and `useOnlineStatus`
// so the test is hermetic — no Firestore, no fetch.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { PreShiftRisk, deriveShift, localIsoDate } from './PreShiftRisk';
import type { ShiftRiskReport } from '../services/shiftRiskPanel/preShiftRiskComposer';
import type { PreShiftRiskOptions } from '../hooks/usePreShiftRisk';
vi.mock('../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({ nodes: [] }),
}));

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
let mockResp: {
  data: {
    panel: ShiftRiskReport;
    dataCompleteness: {
      complete: boolean;
      failedSources: string[];
    };
  } | null;
  loading: boolean;
  error: Error | null;
};
const usePreShiftRiskSpy = vi.fn(
  (_projectId: string | null, _opts?: PreShiftRiskOptions) => mockResp,
);

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: mockSelectedProject }),
}));
vi.mock('../hooks/useOnlineStatus', () => ({
  useOnlineStatus: () => mockIsOnline,
}));
vi.mock('../hooks/usePreShiftRisk', () => ({
  usePreShiftRisk: (projectId: string | null, opts?: PreShiftRiskOptions) =>
    usePreShiftRiskSpy(projectId, opts),
}));
// F.21 added a `useUniversalKnowledge()` read in the page (weather → WBGT heat
// stress protocol). These hermetic smoke tests don't exercise the thermal card,
// so mock the context with no environment: `weather` resolves to null and the
// HeatStressCard branch (gated on `weather` in PreShiftRisk.tsx) stays
// unrendered — exactly the behaviour before F.21. Avoids pulling the real
// provider (Firestore/graph) into a hermetic test.
vi.mock('../contexts/UniversalKnowledgeContext', () => ({
  useUniversalKnowledge: () => ({ environment: null }),
}));

beforeEach(() => {
  mockSelectedProject = null;
  mockIsOnline = true;
  mockResp = { data: null, loading: false, error: null };
  usePreShiftRiskSpy.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

function makePanel(overrides: Partial<ShiftRiskReport> = {}): ShiftRiskReport {
  return {
    projectId: 'p-1',
    shift: 'day',
    date: '2026-05-17',
    riskScore: 45,
    level: 'amber',
    factors: [
      {
        id: 'wind',
        label: 'Viento 13 m/s sobre umbral izaje',
        weight: 15,
        recommendation: 'Suspender izaje y trabajo en altura sobre 1.8m.',
      },
      {
        id: 'fatigue',
        label: '2 trabajador(es) con fatiga alta/crítica',
        weight: 25,
        recommendation: 'No asignar a tareas críticas: Juan Pérez, Ana Silva.',
      },
    ],
    topRecommendations: [
      'No asignar a tareas críticas: Juan Pérez, Ana Silva.',
      'Suspender izaje y trabajo en altura sobre 1.8m.',
    ],
    recommendDelayShiftStart: false,
    ...overrides,
  };
}

function completeData(panel: ShiftRiskReport = makePanel()) {
  return {
    panel,
    dataCompleteness: { complete: true, failedSources: [] },
  };
}

describe('<PreShiftRisk /> page wrapper (Fase F.21)', () => {
  it('renderiza el empty-state cuando no hay proyecto seleccionado', () => {
    mockSelectedProject = null;
    render(<PreShiftRisk />);
    expect(
      screen.getByTestId('pre-shift-risk-page-empty'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/selecciona un proyecto/i),
    ).toBeInTheDocument();
  });

  it('renderiza loading mientras el hook trae datos', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = { data: null, loading: true, error: null };
    render(<PreShiftRisk />);
    expect(screen.getByTestId('pre-shift-risk-loading')).toBeInTheDocument();
  });

  it('renderiza score, nivel y recomendaciones cuando llega el panel', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = {
      data: completeData(),
      loading: false,
      error: null,
    };
    render(<PreShiftRisk />);
    expect(screen.getByTestId('pre-shift-risk-page')).toBeInTheDocument();
    // Score card
    expect(screen.getByTestId('pre-shift-risk-score')).toBeInTheDocument();
    expect(screen.getByText('45')).toBeInTheDocument();
    expect(screen.getByText(/MEDIO/i)).toBeInTheDocument();
    // Recommendations section
    const recommendations = screen.getByTestId(
      'pre-shift-risk-recommendations',
    );
    expect(recommendations).toBeInTheDocument();
    // The recommendation copy appears both in the top-3 list AND inside
    // each factor row, so scope the assertion to the recommendations
    // block to keep the matcher unique.
    expect(
      recommendations.textContent ?? '',
    ).toMatch(/No asignar a tareas críticas/i);
    // Weather + personnel sections
    expect(
      screen.getByTestId('pre-shift-risk-factor-wind'),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId('pre-shift-risk-factor-fatigue'),
    ).toBeInTheDocument();
  });

  it('muestra el banner de postergar turno cuando recommendDelayShiftStart=true', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = {
      data: completeData(
        makePanel({
          riskScore: 82,
          level: 'red',
          recommendDelayShiftStart: true,
        }),
      ),
      loading: false,
      error: null,
    };
    render(<PreShiftRisk />);
    expect(
      screen.getByTestId('pre-shift-risk-delay-recommendation'),
    ).toBeInTheDocument();
    expect(screen.getByText(/postergar el inicio del turno/i)).toBeInTheDocument();
    expect(screen.getByText(/ALTO/i)).toBeInTheDocument();
  });

  it('muestra el chip de offline cuando isOnline=false', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockIsOnline = false;
    mockResp = {
      data: completeData(),
      loading: false,
      error: null,
    };
    render(<PreShiftRisk />);
    expect(
      screen.getByTestId('pre-shift-risk-offline-chip'),
    ).toBeInTheDocument();
  });

  it('muestra una advertencia cuando el servidor declara fuentes incompletas', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = {
      data: {
        panel: makePanel({ riskScore: 0, level: 'green', factors: [] }),
        dataCompleteness: {
          complete: false,
          failedSources: ['tasks', 'environment'],
        },
      },
      loading: false,
      error: null,
    };

    render(<PreShiftRisk />);

    const warning = screen.getByTestId('pre-shift-risk-incomplete-data');
    expect(warning).toBeInTheDocument();
    expect(warning.textContent).toMatch(/datos incompletos/i);
    expect(warning.textContent).toContain('tasks');
    expect(warning.textContent).toContain('environment');
  });

  it('muestra error con el mensaje del hook', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = {
      data: null,
      loading: false,
      error: new Error('Network down'),
    };
    render(<PreShiftRisk />);
    expect(screen.getByTestId('pre-shift-risk-error')).toBeInTheDocument();
    expect(screen.getByText(/conectar con el servidor/i)).toBeInTheDocument();
  });

  // P56-01 follow-up: the composer reports missing fatigue/hire-date data as
  // explicit `fatigue-unknown` / `hire-date-unknown` factors (weight 0). The
  // page partitions factors by fixed id; if these ids are not mapped into the
  // personnel section they are created server-side but silently dropped here.
  it('renderiza los factores fatigue-unknown y hire-date-unknown en la sección de personal', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = {
      data: completeData(
        makePanel({
          factors: [
            {
              id: 'fatigue-unknown',
              label: '2 trabajador(es) sin dato de fatiga',
              weight: 0,
              recommendation: 'Registrar evaluación de fatiga antes del inicio del turno.',
            },
            {
              id: 'hire-date-unknown',
              label: '1 trabajador(es) sin fecha de ingreso',
              weight: 0,
              recommendation: 'Completar fecha de ingreso para verificar antigüedad del personal.',
            },
          ],
        }),
      ),
      loading: false,
      error: null,
    };
    render(<PreShiftRisk />);
    const personnel = screen.getByTestId('pre-shift-risk-personnel');
    expect(personnel.textContent).toContain('sin dato de fatiga');
    expect(personnel.textContent).toContain('sin fecha de ingreso');
  });
});

describe('<PreShiftRisk /> — P56-03 selector de turno y fecha local', () => {
  it('pasa { date, shift: "night" } a usePreShiftRisk al cambiar el selector de turno', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = { data: completeData(), loading: false, error: null };
    render(<PreShiftRisk />);

    fireEvent.change(screen.getByTestId('pre-shift-risk-shift'), {
      target: { value: 'night' },
    });

    const lastCall = usePreShiftRiskSpy.mock.calls.at(-1);
    expect(lastCall?.[0]).toBe('p-1');
    expect(lastCall?.[1]).toMatchObject({
      date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      shift: 'night',
    });
  });

  it('pasa la nueva fecha YYYY-MM-DD a usePreShiftRisk al cambiar el input de fecha', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = { data: completeData(), loading: false, error: null };
    render(<PreShiftRisk />);

    fireEvent.change(screen.getByTestId('pre-shift-risk-date'), {
      target: { value: '2026-06-20' },
    });

    const lastCall = usePreShiftRiskSpy.mock.calls.at(-1);
    expect(lastCall?.[0]).toBe('p-1');
    expect(lastCall?.[1]?.date).toBe('2026-06-20');
  });

  it('deriva la fecha local y turno nocturno a las 22:30 locales sin usar el día UTC siguiente', () => {
    vi.useFakeTimers();
    // Local wall-clock 2026-06-15 22:30 in the runtime's local timezone.
    vi.setSystemTime(new Date(2026, 5, 15, 22, 30, 0));

    // Also verify localIsoDate ignores UTC rollover when local getters say June 15
    // while toISOString() is already June 16 (Chile UTC-4 at 22:30).
    const chileLateEvening = {
      getFullYear: () => 2026,
      getMonth: () => 5,
      getDate: () => 15,
      toISOString: () => '2026-06-16T02:30:00.000Z',
    } as unknown as Date;
    expect(localIsoDate(chileLateEvening)).toBe('2026-06-15');

    expect(deriveShift(new Date(2026, 5, 15, 8, 0, 0))).toBe('day');
    expect(deriveShift(new Date(2026, 5, 15, 16, 0, 0))).toBe('evening');
    expect(deriveShift(new Date(2026, 5, 15, 22, 30, 0))).toBe('night');

    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = { data: completeData(), loading: false, error: null };
    render(<PreShiftRisk />);

    const firstCall = usePreShiftRiskSpy.mock.calls[0];
    expect(firstCall?.[1]).toEqual({ date: '2026-06-15', shift: 'night' });
  });

  it('conserva date y shift elegidos al cambiar de proyecto y consulta con el nuevo projectId', () => {
    mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
    mockResp = { data: completeData(), loading: false, error: null };
    const { rerender } = render(<PreShiftRisk />);

    fireEvent.change(screen.getByTestId('pre-shift-risk-shift'), {
      target: { value: 'evening' },
    });
    fireEvent.change(screen.getByTestId('pre-shift-risk-date'), {
      target: { value: '2026-07-04' },
    });

    mockSelectedProject = { id: 'p-2', name: 'Faena Sur' };
    rerender(<PreShiftRisk />);

    const lastCall = usePreShiftRiskSpy.mock.calls.at(-1);
    expect(lastCall?.[0]).toBe('p-2');
    expect(lastCall?.[1]).toEqual({ date: '2026-07-04', shift: 'evening' });
  });
});

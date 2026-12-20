// @vitest-environment jsdom
//
// Praeventio Guard — B-protocols page wrapper tests for <PlanesiEvaluation />
// + Audit-P45 (ticket 43aaa66d-73fe-81d1-87dc-d2325cd88513):
//   - Atmospheric pressure input (Art. 63 DS 594, 400..800 mmHg)
//   - Visible historyError with Retry button (never misleading empty state)
//   - Offline guard (`useOnlineStatus`) + full state reset on project change

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { PlanesiEvaluation } from './PlanesiEvaluation';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, fallback?: string) =>
      typeof fallback === 'string' ? fallback : k,
  }),
}));

let mockSelectedProject: { id: string; name: string } | null = null;
let mockOnline = true;

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: mockSelectedProject }),
}));

vi.mock('../hooks/useOnlineStatus', () => ({
  useOnlineStatus: () => mockOnline,
}));

const evaluateMock = vi.fn();
const recordMock = vi.fn();
const listMock = vi.fn();

vi.mock('../hooks/useProtocols', () => ({
  evaluatePlanesiRemote: (...args: unknown[]) => evaluateMock(...args),
  recordPlanesiAssessment: (...args: unknown[]) => recordMock(...args),
  listProtocolAssessments: (...args: unknown[]) => listMock(...args),
}));

// 0,06 mg/m³ cuarzo @ 12 h → Fj 0,50 → 150% LPP → NR4 / GE1 (engine truth).
const grade1Result = {
  silicaType: 'cuarzo',
  lppMgM3: 0.08,
  jornadaFactor: 0.5,
  altitudeFactor: 1,
  correctedLppMgM3: 0.04,
  percentOfLpp: 150,
  ambientRiskLevel: 4,
  ambientReevaluation:
    'Nivel de Riesgo 4 (Cpp sobre el LPP): el organismo administrador debe prescribir medidas de control inmediatas y notificar a la Autoridad Sanitaria Regional (protocolo sílice MINSAL, 6.6.1.1); reevaluar tras corregir.',
  exposureGrade: 1,
  surveillanceRequired: true,
  surveillancePeriodicity:
    'Grado de Exposición 1 (≥ 50% y hasta 2× LPP): radiografía de tórax cada 2 años (Tabla 7-1).',
  planesiActivated: false,
  exceedsLegalLimit: true,
  exceedsMaxPermitted: false,
  recommendation:
    'Supera el LPP. Implementar controles según jerarquía: sustitución del material con sílice, humectación de polvos, ventilación local exhaustora y cabinas cerradas con filtro; respirador con filtro P100 y prueba de ajuste anual solo como último recurso mientras se corrige el origen.',
};

beforeEach(() => {
  mockSelectedProject = { id: 'p-1', name: 'Faena Norte' };
  mockOnline = true;
  evaluateMock.mockReset().mockResolvedValue({ result: grade1Result });
  recordMock.mockReset().mockResolvedValue({ id: 'a-1', result: grade1Result });
  listMock.mockReset().mockResolvedValue({ assessments: [] });
});

afterEach(() => {
  cleanup();
});

describe('<PlanesiEvaluation /> page (B-protocols, módulo sílice)', () => {
  it('renderiza el empty-state cuando no hay proyecto seleccionado', () => {
    mockSelectedProject = null;
    render(<PlanesiEvaluation />);
    expect(screen.getByTestId('planesi-page-empty')).toBeInTheDocument();
  });

  it('renderiza formulario, marco legal D.S. 594 Art. 66 y disclaimer ADR 0012', async () => {
    render(<PlanesiEvaluation />);
    expect(screen.getByTestId('planesi-page')).toBeInTheDocument();
    expect(screen.getByTestId('planesi-legal-frame')).toBeInTheDocument();
    expect(screen.getByTestId('protocols-disclaimer')).toBeInTheDocument();
    expect(screen.getByTestId('planesi-concentration-input')).toBeInTheDocument();
    expect(screen.getByTestId('planesi-hours-input')).toBeInTheDocument();
    expect(screen.getByTestId('planesi-silica-type-select')).toBeInTheDocument();
    expect(screen.getByTestId('planesi-pressure-input')).toBeInTheDocument();
    await waitFor(() => expect(listMock).toHaveBeenCalledWith('p-1', 'PLANESI'));
  });

  it('calcular llama al remoto (coma decimal chilena aceptada) y muestra % LPP + grado + vigilancia', async () => {
    render(<PlanesiEvaluation />);
    fireEvent.change(screen.getByTestId('planesi-concentration-input'), {
      target: { value: '0,06' },
    });
    fireEvent.change(screen.getByTestId('planesi-hours-input'), {
      target: { value: '12' },
    });
    fireEvent.click(screen.getByTestId('planesi-calculate-btn'));
    await waitFor(() => expect(evaluateMock).toHaveBeenCalledTimes(1));
    expect(evaluateMock).toHaveBeenCalledWith('p-1', {
      input: {
        concentrationMgM3: 0.06,
        exposureHoursPerDay: 12,
        silicaType: 'cuarzo',
      },
    });
    expect(await screen.findByTestId('planesi-result')).toBeInTheDocument();
    expect(screen.getByTestId('planesi-grade-badge')).toHaveTextContent('planesi.grade_1');
    expect(screen.getByTestId('planesi-legal-limit')).toHaveTextContent(
      /Supera el límite permisible/,
    );
    // Surveillance periodicity = the engine's es-CL string, verbatim.
    expect(screen.getByTestId('planesi-surveillance')).toHaveTextContent(
      /radiografía de tórax cada 2 años/i,
    );
    expect(screen.getByText(/humectación de polvos/)).toBeInTheDocument();
  });

  it('muestra el aviso de activación PLANESI cuando el motor lo marca', async () => {
    evaluateMock.mockResolvedValue({
      result: { ...grade1Result, planesiActivated: true },
    });
    render(<PlanesiEvaluation />);
    fireEvent.click(screen.getByTestId('planesi-calculate-btn'));
    expect(await screen.findByTestId('planesi-activated')).toBeInTheDocument();
    expect(screen.getByTestId('planesi-activated')).toHaveTextContent(/0,1 mg\/m³/);
  });

  it('guardar llama al mutador y refresca el historial', async () => {
    render(<PlanesiEvaluation />);
    fireEvent.change(screen.getByTestId('planesi-task-input'), {
      target: { value: 'Perforación frente 3' },
    });
    fireEvent.change(screen.getByTestId('planesi-concentration-input'), {
      target: { value: '0,06' },
    });
    fireEvent.change(screen.getByTestId('planesi-hours-input'), {
      target: { value: '12' },
    });
    fireEvent.click(screen.getByTestId('planesi-calculate-btn'));
    await screen.findByTestId('planesi-result');
    listMock.mockClear();
    fireEvent.click(screen.getByTestId('planesi-save-btn'));
    await waitFor(() => expect(recordMock).toHaveBeenCalledTimes(1));
    expect(recordMock).toHaveBeenCalledWith('p-1', {
      input: {
        concentrationMgM3: 0.06,
        exposureHoursPerDay: 12,
        silicaType: 'cuarzo',
      },
      taskName: 'Perforación frente 3',
    });
    await waitFor(() => expect(listMock).toHaveBeenCalledWith('p-1', 'PLANESI'));
    expect(screen.getByTestId('planesi-status')).toBeInTheDocument();
  });

  it('renderiza el historial persistido del proyecto', async () => {
    listMock.mockResolvedValue({
      assessments: [
        {
          id: 'a-3',
          projectId: 'p-1',
          protocol: 'PLANESI',
          taskName: 'Chancado primario',
          workerId: 'ges-chancado',
          inputs: { concentrationMgM3: 0.5, exposureHoursPerDay: 8 },
          result: { ...grade1Result, exposureGrade: 3, percentOfLpp: 625 },
          computedAt: '2026-06-09T15:30:00.000Z',
          metadata: { author: 'uid-1', signedAt: null },
        },
      ],
    });
    render(<PlanesiEvaluation />);
    expect(await screen.findByTestId('planesi-history-item-a-3')).toBeInTheDocument();
    expect(screen.getByText('Chancado primario')).toBeInTheDocument();
  });
});

describe('<PlanesiEvaluation /> — Audit-P45 presión atmosférica, historyError, offline y reset', () => {
  it('incluye atmosphericPressureMmHg: 600 en el payload cuando se ingresa 600, lo omite si está vacío y rechaza fuera de rango', async () => {
    render(<PlanesiEvaluation />);

    // Valid pressure 600 mmHg
    fireEvent.change(screen.getByTestId('planesi-pressure-input'), {
      target: { value: '600' },
    });
    fireEvent.click(screen.getByTestId('planesi-calculate-btn'));
    await waitFor(() => expect(evaluateMock).toHaveBeenCalledTimes(1));
    expect(evaluateMock).toHaveBeenLastCalledWith('p-1', {
      input: expect.objectContaining({ atmosphericPressureMmHg: 600 }),
    });

    // Out-of-range pressure 300 mmHg → validation error, no remote call
    evaluateMock.mockClear();
    fireEvent.change(screen.getByTestId('planesi-pressure-input'), {
      target: { value: '300' },
    });
    fireEvent.click(screen.getByTestId('planesi-calculate-btn'));
    expect(screen.getByTestId('planesi-error')).toBeInTheDocument();
    expect(evaluateMock).not.toHaveBeenCalled();

    // Empty pressure → omitted from payload
    fireEvent.change(screen.getByTestId('planesi-pressure-input'), {
      target: { value: '' },
    });
    fireEvent.click(screen.getByTestId('planesi-calculate-btn'));
    await waitFor(() => expect(evaluateMock).toHaveBeenCalledTimes(1));
    const sentInput = evaluateMock.mock.calls[0][1].input as Record<string, unknown>;
    expect(sentInput.atmosphericPressureMmHg).toBeUndefined();
  });

  it('muestra historyError con role="alert" y botón Reintentar cuando falla listProtocolAssessments', async () => {
    listMock
      .mockRejectedValueOnce(new Error('network_error'))
      .mockResolvedValueOnce({ assessments: [] });

    render(<PlanesiEvaluation />);

    expect(await screen.findByTestId('planesi-history-error')).toBeInTheDocument();
    expect(screen.getByTestId('planesi-history-error')).toHaveAttribute('role', 'alert');
    expect(screen.queryByTestId('planesi-history-empty')).toBeNull();

    fireEvent.click(screen.getByTestId('planesi-history-retry'));

    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId('planesi-history-empty')).toBeInTheDocument();
  });

  it('en modo offline deshabilita calcular, muestra aviso honesto y no llama a refreshHistory', async () => {
    mockOnline = false;
    render(<PlanesiEvaluation />);

    expect(screen.getByTestId('planesi-offline-notice')).toBeInTheDocument();
    expect(screen.getByTestId('planesi-calculate-btn')).toBeDisabled();
    await new Promise((r) => setTimeout(r, 20));
    expect(listMock).not.toHaveBeenCalled();
  });

  it('limpia inputs, errores y resultado al cambiar de proyecto', async () => {
    const { rerender } = render(<PlanesiEvaluation />);

    fireEvent.change(screen.getByTestId('planesi-weekly-input'), {
      target: { value: '48' },
    });
    fireEvent.change(screen.getByTestId('planesi-pressure-input'), {
      target: { value: '600' },
    });
    fireEvent.click(screen.getByTestId('planesi-calculate-btn'));
    expect(await screen.findByTestId('planesi-result')).toBeInTheDocument();

    mockSelectedProject = { id: 'p-2', name: 'Faena Altura' };
    rerender(<PlanesiEvaluation />);

    expect((screen.getByTestId('planesi-weekly-input') as HTMLInputElement).value).toBe('');
    expect((screen.getByTestId('planesi-pressure-input') as HTMLInputElement).value).toBe('');
    expect(screen.queryByTestId('planesi-result')).toBeNull();
    await waitFor(() => expect(listMock).toHaveBeenCalledWith('p-2', 'PLANESI'));
  });
});

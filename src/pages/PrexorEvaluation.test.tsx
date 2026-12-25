// @vitest-environment jsdom
//
// P180-01 tests for `<PrexorEvaluation />` and `calculatePrexor`:
//   - Starts with NO preloaded demo rows (`prexor-measurements-empty`).
//   - Rejects empty measurements, durationHours <= 0, and shift sum > 24 h.
//   - Positive valid measurement calculates, enables save, and persists.
//   - Project switch resets draft state.
//   - `calculatePrexor` throws on durationHours === 0 and sum > 24 h while
//     preserving exact DS 594 Q=3 dB calculation for positive exposures.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { PrexorEvaluation } from './PrexorEvaluation';
import { calculatePrexor, type PrexorResult } from '../services/protocols/prexor';

const H = vi.hoisted(() => ({
  selectedProject: { id: 'proj-1', name: 'Faena Norte' } as { id: string; name: string } | null,
  calculateMock: vi.fn(),
  recordMock: vi.fn(),
  listMock: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, fallback?: string) => (typeof fallback === 'string' ? fallback : k),
  }),
}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: H.selectedProject }),
}));

vi.mock('../hooks/useProtocols', () => ({
  calculatePrexorRemote: (...args: unknown[]) => H.calculateMock(...args),
  recordPrexorAssessment: (...args: unknown[]) => H.recordMock(...args),
  listProtocolAssessments: (...args: unknown[]) => H.listMock(...args),
}));

const SAMPLE_RESULT: PrexorResult = {
  dosePercent: 100,
  leqEq8hDbA: 85,
  riskLevel: 'significativo',
  recommendation: 'Vigilancia ambiental anual.',
  exceedsLegalLimit: false,
};

beforeEach(() => {
  H.selectedProject = { id: 'proj-1', name: 'Faena Norte' };
  H.calculateMock.mockReset().mockResolvedValue({ result: SAMPLE_RESULT });
  H.recordMock.mockReset().mockResolvedValue({ id: 'ass-1', result: SAMPLE_RESULT });
  H.listMock.mockReset().mockResolvedValue({ assessments: [] });
});

afterEach(() => {
  cleanup();
});

describe('<PrexorEvaluation /> — P180-01 no demo rows & positive exposure enforcement', () => {
  it('renders empty-project notice when no project is selected', () => {
    H.selectedProject = null;
    render(<PrexorEvaluation />);
    expect(screen.getByTestId('prexor-page-empty')).toBeInTheDocument();
  });

  it('starts without demo measurements and rejects calculating with 0 rows', async () => {
    render(<PrexorEvaluation />);
    expect(screen.getByTestId('prexor-measurements-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('prexor-measurement-row-0')).toBeNull();
    expect((screen.getByTestId('prexor-save-btn') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByTestId('prexor-calculate-btn'));
    const err = await waitFor(() => screen.getByTestId('prexor-error'));
    expect(err.textContent).toMatch(/al menos una medición/i);
    expect(H.calculateMock).not.toHaveBeenCalled();
    expect(H.recordMock).not.toHaveBeenCalled();
  });

  it('rejects durationHours = 0 and never calls calculatePrexorRemote', async () => {
    render(<PrexorEvaluation />);
    fireEvent.click(screen.getByTestId('prexor-add-row-btn'));
    fireEvent.change(screen.getByTestId('prexor-duration-input-0'), { target: { value: '0' } });
    fireEvent.change(screen.getByTestId('prexor-level-input-0'), { target: { value: '90' } });

    fireEvent.click(screen.getByTestId('prexor-calculate-btn'));
    const err = await waitFor(() => screen.getByTestId('prexor-error'));
    expect(err.textContent).toMatch(/mayor a 0/i);
    expect(H.calculateMock).not.toHaveBeenCalled();
  });

  it('rejects total shift duration > 24 hours across multiple rows', async () => {
    render(<PrexorEvaluation />);
    fireEvent.click(screen.getByTestId('prexor-add-row-btn'));
    fireEvent.click(screen.getByTestId('prexor-add-row-btn'));
    fireEvent.change(screen.getByTestId('prexor-duration-input-0'), { target: { value: '16' } });
    fireEvent.change(screen.getByTestId('prexor-level-input-0'), { target: { value: '85' } });
    fireEvent.change(screen.getByTestId('prexor-duration-input-1'), { target: { value: '12' } });
    fireEvent.change(screen.getByTestId('prexor-level-input-1'), { target: { value: '88' } });

    fireEvent.click(screen.getByTestId('prexor-calculate-btn'));
    const err = await waitFor(() => screen.getByTestId('prexor-error'));
    expect(err.textContent).toMatch(/24 horas/i);
    expect(H.calculateMock).not.toHaveBeenCalled();
  });

  it('calculates and saves a valid positive measurement and refreshes history', async () => {
    render(<PrexorEvaluation />);
    fireEvent.change(screen.getByTestId('prexor-task-input'), {
      target: { value: 'Sala chancado' },
    });
    fireEvent.click(screen.getByTestId('prexor-add-row-btn'));
    fireEvent.change(screen.getByTestId('prexor-duration-input-0'), { target: { value: '8' } });
    fireEvent.change(screen.getByTestId('prexor-level-input-0'), { target: { value: '85' } });

    fireEvent.click(screen.getByTestId('prexor-calculate-btn'));
    await waitFor(() => expect(screen.getByTestId('prexor-result')).toBeInTheDocument());
    expect(H.calculateMock).toHaveBeenCalledWith('proj-1', {
      measurements: [{ durationHours: 8, levelDbA: 85 }],
    });

    fireEvent.click(screen.getByTestId('prexor-save-btn'));
    await waitFor(() => expect(H.recordMock).toHaveBeenCalledTimes(1));
    expect(H.recordMock).toHaveBeenCalledWith('proj-1', {
      measurements: [{ durationHours: 8, levelDbA: 85 }],
      taskName: 'Sala chancado',
    });
    expect(screen.getByTestId('prexor-status')).toBeInTheDocument();
  });

  it('resets draft rows and task when switching active project', () => {
    const { rerender } = render(<PrexorEvaluation />);
    fireEvent.change(screen.getByTestId('prexor-task-input'), {
      target: { value: 'Taller A' },
    });
    fireEvent.click(screen.getByTestId('prexor-add-row-btn'));
    expect(screen.getByTestId('prexor-measurement-row-0')).toBeInTheDocument();

    H.selectedProject = { id: 'proj-2', name: 'Faena Sur' };
    rerender(<PrexorEvaluation />);
    expect((screen.getByTestId('prexor-task-input') as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('prexor-measurements-empty')).toBeInTheDocument();
  });
});

describe('calculatePrexor — P180-01 engine validation & regression', () => {
  it('throws on durationHours <= 0 and total shift > 24 h', () => {
    expect(() => calculatePrexor([{ durationHours: 0, levelDbA: 90 }])).toThrow(/PREXOR:/);
    expect(() => calculatePrexor([{ durationHours: -1, levelDbA: 90 }])).toThrow(/PREXOR:/);
    expect(() =>
      calculatePrexor([
        { durationHours: 14, levelDbA: 85 },
        { durationHours: 12, levelDbA: 85 },
      ]),
    ).toThrow(/PREXOR:/);
  });

  it('preserves DS 594 Q=3 dB calculation for positive exposures (8h @ 90 dB → ~317.5% alto)', () => {
    const res = calculatePrexor([{ durationHours: 8, levelDbA: 90 }]);
    expect(res.dosePercent).toBeCloseTo(317.48, 1);
    expect(res.leqEq8hDbA).toBeCloseTo(90, 1);
    expect(res.riskLevel).toBe('alto');
    expect(res.exceedsLegalLimit).toBe(true);
  });
});

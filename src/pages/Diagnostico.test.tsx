// @vitest-environment jsdom
//
// P156-03 regression tests for `<Diagnostico />`:
//   (a) Both writes succeed → 2 addNode calls, 2nd linked via connections:[diagnosisId], complete UI.
//   (b) 1st write returns null → 2nd never runs, failed alert, no false success.
//   (c) 2nd write returns null → partial alert, no false success, retry enabled.
//   (d) Retry after (c) → 1st DOCUMENT node is NOT recreated, only RISK node is created.
//   (e) 2nd write throws → partial/error alert, no false success.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { Diagnostico } from './Diagnostico';
import { NodeType } from '../types';

const H = vi.hoisted(() => ({
  addNode: vi.fn(),
  analyzeRiskWithAI: vi.fn(),
  bootstrapProjectKnowledge: vi.fn(async (..._args: unknown[]) => undefined),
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
  useProject: () => ({
    selectedProject: { id: 'proj-1', name: 'Faena Norte', industry: 'Minería' },
  }),
}));

vi.mock('../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({
    addNode: (...args: unknown[]) => H.addNode(...args),
  }),
}));

vi.mock('../services/geminiService', () => ({
  analyzeRiskWithAI: (...args: unknown[]) => H.analyzeRiskWithAI(...args),
}));

vi.mock('../hooks/useIndustryIntegration', () => ({
  useIndustryIntegration: () => ({
    bootstrapProjectKnowledge: (...args: unknown[]) => H.bootstrapProjectKnowledge(...args),
  }),
}));

vi.mock('../utils/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

async function advanceToStep3() {
  render(<Diagnostico />);
  fireEvent.change(screen.getByPlaceholderText(/Cordillera/i), {
    target: { value: 'Antofagasta 2500m' },
  });
  fireEvent.change(screen.getByPlaceholderText('Ej: 150'), {
    target: { value: '120' },
  });
  fireEvent.click(screen.getByText('Talleres'));
  fireEvent.click(screen.getByText(/Siguiente Paso/i));

  fireEvent.change(screen.getByPlaceholderText(/Perforación/i), {
    target: { value: 'Mantenimiento mecánico y soldadura estructural en talleres' },
  });
  fireEvent.click(screen.getByText(/Generar Semilla IPER/i));

  await waitFor(() => {
    expect(screen.getByTestId('diagnostico-save-btn')).toBeInTheDocument();
  });
}

beforeEach(() => {
  H.addNode.mockReset();
  H.analyzeRiskWithAI.mockReset().mockResolvedValue({
    normativa: 'DS 594 / Ley 16.744',
    controles: ['Bloqueo LOTO', 'EPP certificado', 'Charla 5 minutos'],
    recomendaciones: ['Inspección diaria'],
  });
  H.bootstrapProjectKnowledge.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

describe('<Diagnostico /> — P156-03 verified two-write save & idempotent retry', () => {
  it('(a) both writes succeed → creates DOCUMENT then RISK linked to diagnosisId and shows complete', async () => {
    H.addNode
      .mockResolvedValueOnce({ id: 'diag-1' })
      .mockResolvedValueOnce({ id: 'risk-1' });

    await advanceToStep3();
    fireEvent.click(screen.getByTestId('diagnostico-save-btn'));

    await waitFor(() => {
      expect(screen.getByText('Guardado en Zettelkasten')).toBeInTheDocument();
    });
    expect(H.addNode).toHaveBeenCalledTimes(2);
    expect((H.addNode.mock.calls[0][0] as { type: string }).type).toBe(NodeType.DOCUMENT);
    expect(H.addNode.mock.calls[1][0]).toMatchObject({
      type: NodeType.RISK,
      connections: ['diag-1'],
    });
    expect(screen.queryByTestId('diagnostico-save-feedback')).toBeNull();
  });

  it('(b) 1st addNode returns null → does NOT run 2nd write and shows failed alert without success', async () => {
    H.addNode.mockResolvedValueOnce(null);

    await advanceToStep3();
    fireEvent.click(screen.getByTestId('diagnostico-save-btn'));

    const feedback = await waitFor(() => screen.getByTestId('diagnostico-save-feedback'));
    expect(feedback.getAttribute('data-status')).toBe('failed');
    expect(H.addNode).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Guardado en Zettelkasten')).toBeNull();
  });

  it('(c) & (d) 2nd addNode returns null → shows partial alert without success; retry only creates RISK without duplicating DOCUMENT', async () => {
    H.addNode
      .mockResolvedValueOnce({ id: 'diag-1' })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'risk-1' });

    await advanceToStep3();
    fireEvent.click(screen.getByTestId('diagnostico-save-btn'));

    const feedback = await waitFor(() => screen.getByTestId('diagnostico-save-feedback'));
    expect(feedback.getAttribute('data-status')).toBe('partial');
    expect(feedback.textContent).toMatch(/no se duplicará/i);
    expect(screen.queryByText('Guardado en Zettelkasten')).toBeNull();

    const saveBtn = screen.getByTestId('diagnostico-save-btn') as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);

    // Retry: must NOT call DOCUMENT addNode again, only RISK with connections: ['diag-1'].
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(screen.getByText('Guardado en Zettelkasten')).toBeInTheDocument();
    });
    expect(H.addNode).toHaveBeenCalledTimes(3);
    const docCalls = H.addNode.mock.calls.filter(
      (c) => (c[0] as { type: string }).type === NodeType.DOCUMENT,
    );
    const riskCalls = H.addNode.mock.calls.filter(
      (c) => (c[0] as { type: string }).type === NodeType.RISK,
    );
    expect(docCalls).toHaveLength(1);
    expect(riskCalls).toHaveLength(2);
    expect(riskCalls[1][0]).toMatchObject({ connections: ['diag-1'] });
  });

  it('(e) 2nd addNode throws → surfaces partial error alert and never marks saved', async () => {
    H.addNode
      .mockResolvedValueOnce({ id: 'diag-2' })
      .mockRejectedValueOnce(new Error('IndexedDB write failed'));

    await advanceToStep3();
    fireEvent.click(screen.getByTestId('diagnostico-save-btn'));

    const feedback = await waitFor(() => screen.getByTestId('diagnostico-save-feedback'));
    expect(feedback.getAttribute('data-status')).toBe('partial');
    expect(screen.queryByText('Guardado en Zettelkasten')).toBeNull();
  });
});

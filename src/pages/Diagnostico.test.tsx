// @vitest-environment jsdom
//
// P156-03 + P156-02 regression tests for `<Diagnostico />` and `useIndustryIntegration`:
//   - P156-03: verifies both writes (DOCUMENT + RISK) and idempotent partial retry.
//   - P156-02: generation does NOT seed knowledge before confirmation; confirmation
//     runs idempotent bootstrap with visible outcome; existing nodes are skipped;
//     addNode -> null yields success:false with failed list.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, renderHook, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { Diagnostico } from './Diagnostico';
import { NodeType, type RiskNode } from '../types';

const H = vi.hoisted(() => ({
  nodes: [] as RiskNode[],
  addNode: vi.fn(),
  analyzeRiskWithAI: vi.fn(),
  bootstrapProjectKnowledge: vi.fn(),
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
    nodes: H.nodes,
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
  H.nodes = [];
  H.addNode.mockReset();
  H.analyzeRiskWithAI.mockReset().mockResolvedValue({
    normativa: 'DS 594 / Ley 16.744',
    controles: ['Bloqueo LOTO', 'EPP certificado', 'Charla 5 minutos'],
    recomendaciones: ['Inspección diaria'],
  });
  H.bootstrapProjectKnowledge.mockReset().mockResolvedValue({
    success: true,
    created: ['D.S. 594/1999 (Condiciones Sanitarias)'],
    skipped: [],
    failed: [],
    message: 'ok',
  });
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

describe('<Diagnostico /> & useIndustryIntegration — P156-02 confirmed & idempotent knowledge bootstrap', () => {
  it('generating the matrix does NOT call bootstrapProjectKnowledge; confirming triggers it and surfaces outcome', async () => {
    H.addNode
      .mockResolvedValueOnce({ id: 'diag-10' })
      .mockResolvedValueOnce({ id: 'risk-10' });
    H.bootstrapProjectKnowledge.mockResolvedValueOnce({
      success: true,
      created: ['Norma A', 'Curso B'],
      skipped: ['Norma Existente'],
      failed: [],
      message: 'ok',
    });

    await advanceToStep3();
    // Option A: generation step never seeds knowledge nodes before user confirms.
    expect(H.bootstrapProjectKnowledge).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('diagnostico-save-btn'));
    const knowledgeBox = await waitFor(() =>
      screen.getByTestId('diagnostico-knowledge-feedback'),
    );
    expect(H.bootstrapProjectKnowledge).toHaveBeenCalledTimes(1);
    expect(H.bootstrapProjectKnowledge).toHaveBeenCalledWith('proj-1', 'Minería');
    expect(knowledgeBox.getAttribute('data-ok')).toBe('true');
    expect(knowledgeBox.textContent).toContain('se crearon 2');
    expect(knowledgeBox.textContent).toContain('1 ya existían');
  });

  it('surfaces non-blocking warning when bootstrapProjectKnowledge reports failure', async () => {
    H.addNode
      .mockResolvedValueOnce({ id: 'diag-11' })
      .mockResolvedValueOnce({ id: 'risk-11' });
    H.bootstrapProjectKnowledge.mockResolvedValueOnce({
      success: false,
      created: [],
      skipped: [],
      failed: ['Norma A'],
      message: 'failed',
    });

    await advanceToStep3();
    fireEvent.click(screen.getByTestId('diagnostico-save-btn'));

    const knowledgeBox = await waitFor(() =>
      screen.getByTestId('diagnostico-knowledge-feedback'),
    );
    expect(knowledgeBox.getAttribute('data-ok')).toBe('false');
    expect(knowledgeBox.textContent).toMatch(/1 fallidos/i);
  });

  it('real useIndustryIntegration skips already-present nodes by (projectId, type, title) and reports failed when addNode returns null', async () => {
    const actualMod = await vi.importActual<
      typeof import('../hooks/useIndustryIntegration')
    >('../hooks/useIndustryIntegration');

    H.nodes = [
      {
        id: 'existing-1',
        projectId: 'proj-1',
        type: NodeType.NORMATIVE,
        title: 'D.S. 594/1999 (Condiciones Sanitarias)',
        description: '',
        tags: [],
        connections: [],
        metadata: {},
        createdAt: '2026-01-01',
        updatedAt: '2026-01-01',
      },
      {
        id: 'existing-2',
        projectId: 'proj-1',
        type: NodeType.TRAINING,
        title: 'Inducción ODI General',
        description: '',
        tags: [],
        connections: [],
        metadata: {},
        createdAt: '2026-01-01',
        updatedAt: '2026-01-01',
      },
    ];

    // First run: existing nodes are skipped, new ones succeed.
    H.addNode.mockImplementation(async (nodeData: { title: string }) => ({
      id: `new-${nodeData.title}`,
    }));

    const { result } = renderHook(() => actualMod.useIndustryIntegration());
    const outcomeOk = await result.current.bootstrapProjectKnowledge('proj-1', 'Manufactura');
    expect(outcomeOk.success).toBe(true);
    expect(outcomeOk.skipped).toContain('D.S. 594/1999 (Condiciones Sanitarias)');
    expect(outcomeOk.skipped).toContain('Inducción ODI General');
    const createdTitles = H.addNode.mock.calls.map((c) => (c[0] as { title: string }).title);
    expect(createdTitles).not.toContain('D.S. 594/1999 (Condiciones Sanitarias)');
    expect(createdTitles).not.toContain('Inducción ODI General');

    // Second run with addNode returning null → success MUST be false and failed non-empty.
    H.addNode.mockReset().mockResolvedValue(null);
    const outcomeFail = await result.current.bootstrapProjectKnowledge('proj-1', 'Manufactura');
    expect(outcomeFail.success).toBe(false);
    expect(outcomeFail.failed.length).toBeGreaterThan(0);
  });
});

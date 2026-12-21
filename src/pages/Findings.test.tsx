// @vitest-environment jsdom
//
// P158-01 regression tests for `<Findings />` AI action-plan generation:
//   - Anchors `originProjectId` before the async `generateActionPlan` await so
//     switching projects mid-flight never writes tasks or audit logs into B.
//   - Counts only genuinely linked tasks (`addConnection` === true) and never
//     shows `findings.toast_success` when `linked < total`.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { Findings } from './Findings';
import { NodeType } from '../types';

const H = vi.hoisted(() => ({
  selectedProject: { id: 'proj-A', name: 'Faena A' } as { id: string; name: string } | null,
  nodes: [] as Array<Record<string, unknown>>,
  addNode: vi.fn(),
  addConnection: vi.fn(),
  generateActionPlan: vi.fn(),
  logAuditAction: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: H.selectedProject }),
}));

vi.mock('../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({
    nodes: H.nodes,
    loading: false,
    addNode: (...args: unknown[]) => H.addNode(...args),
    addConnection: (...args: unknown[]) => H.addConnection(...args),
  }),
}));

vi.mock('../services/geminiService', () => ({
  generateActionPlan: (...args: unknown[]) => H.generateActionPlan(...args),
}));

vi.mock('../services/auditService', () => ({
  logAuditAction: (...args: unknown[]) => H.logAuditAction(...args),
}));

vi.mock('../components/findings/AddFindingModal', () => ({
  AddFindingModal: () => null,
}));

vi.mock('../components/etl/CsvImportExportModal', () => ({
  CsvImportExportModal: () => null,
}));

beforeEach(() => {
  H.selectedProject = { id: 'proj-A', name: 'Faena A' };
  H.nodes = [
    {
      id: 'finding-1',
      type: NodeType.FINDING,
      title: 'Baranda suelta en nivel 3',
      description: 'Riesgo de caída en pasarela norte',
      projectId: 'proj-A',
      createdAt: '2026-06-01T10:00:00.000Z',
      metadata: {
        severity: 'Alta',
        category: 'Altura',
        location: 'Nivel 3',
        status: 'Abierto',
      },
    },
  ];
  H.addNode.mockReset();
  H.addConnection.mockReset();
  H.generateActionPlan.mockReset();
  H.logAuditAction.mockReset().mockResolvedValue(undefined);
});

describe('<Findings /> — P158-01 AI plan project anchoring & honest link count', () => {
  it('anchors originProjectId across a mid-flight project switch and does not claim toast_success when tasks abort/fail to link', async () => {
    let resolvePlan!: (value: { tareas: Array<{ titulo: string; descripcion: string; prioridad: string; plazoDias: number }> }) => void;
    H.generateActionPlan.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePlan = resolve;
      }),
    );
    // Simulate useRiskEngine aborting cross-project writes after switch to proj-B.
    H.addNode.mockResolvedValue(null);

    const { rerender } = render(<Findings />);
    fireEvent.click(screen.getByText('findings.ai_plan'));

    // Supervisor switches to proj-B while AI plan is still generating.
    H.selectedProject = { id: 'proj-B', name: 'Faena B' };
    rerender(<Findings />);

    await act(async () => {
      resolvePlan({
        tareas: [
          { titulo: 'Fijar baranda', descripcion: 'Apretar pernos', prioridad: 'Alta', plazoDias: 1 },
          { titulo: 'Inspeccionar pasarela', descripcion: 'Revisar soldadura', prioridad: 'Media', plazoDias: 3 },
        ],
      });
    });

    await waitFor(() => {
      expect(H.logAuditAction).toHaveBeenCalledTimes(1);
    });

    // Every addNode call requested proj-A (never proj-B).
    expect(H.addNode).toHaveBeenCalledTimes(2);
    for (const call of H.addNode.mock.calls) {
      expect((call[0] as { projectId: string }).projectId).toBe('proj-A');
    }
    expect(H.addConnection).not.toHaveBeenCalled();

    // Audit anchored to proj-A with 0 linked tasks.
    expect(H.logAuditAction).toHaveBeenCalledWith(
      'GENERATE_ACTION_PLAN',
      'Findings',
      expect.objectContaining({
        findingId: 'finding-1',
        tasksGenerated: 0,
        tasksLinked: 0,
      }),
      'proj-A',
    );

    const toast = screen.getByTestId('findings-plan-toast');
    expect(toast.textContent).not.toContain('findings.toast_success');
    expect(toast.textContent).toContain('findings.toast_partial');
  });

  it('shows partial toast (NOT toast_success) when tasks are created but addConnection returns false for one', async () => {
    H.generateActionPlan.mockResolvedValueOnce({
      tareas: [
        { titulo: 'Tarea 1', descripcion: 'Desc 1', prioridad: 'Alta', plazoDias: 1 },
        { titulo: 'Tarea 2', descripcion: 'Desc 2', prioridad: 'Media', plazoDias: 2 },
      ],
    });
    H.addNode
      .mockResolvedValueOnce({ id: 'task-1', projectId: 'proj-A' })
      .mockResolvedValueOnce({ id: 'task-2', projectId: 'proj-A' });
    H.addConnection
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    render(<Findings />);
    fireEvent.click(screen.getByText('findings.ai_plan'));

    await waitFor(() => {
      expect(H.logAuditAction).toHaveBeenCalledTimes(1);
    });

    expect(H.logAuditAction).toHaveBeenCalledWith(
      'GENERATE_ACTION_PLAN',
      'Findings',
      expect.objectContaining({
        tasksGenerated: 1,
        tasksCreated: 2,
        tasksLinked: 1,
      }),
      'proj-A',
    );

    const toast = screen.getByTestId('findings-plan-toast');
    expect(toast.textContent).not.toContain('findings.toast_success');
    expect(toast.textContent).toContain('findings.toast_partial');
  });
});

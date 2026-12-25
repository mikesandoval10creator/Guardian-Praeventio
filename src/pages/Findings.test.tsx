// @vitest-environment jsdom
//
// P158-01 + P158-03 + P158-02 regression tests for `<Findings />`:
//   - P158-01: Anchors `originProjectId` before the async `generateActionPlan`
//     await and counts only genuinely linked tasks (`addConnection` === true).
//   - P158-03: Normalizes missing/unknown status & severity as neutral
//     ("Por revisar", never green) and closes metrics (`total === open + resolved + unknown`).
//   - P158-02: CSV import/export uses the canonical `nodes` (NodeType.FINDING)
//     model via `useRiskEngine().addNode` + `liveExportRows` (never `projects/{pid}/findings`).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import {
  Findings,
  normalizeFindingStatus,
  normalizeFindingSeverity,
  findingsRowToRiskNode,
  riskNodeToFindingsRow,
} from './Findings';
import { getAdapter, type FindingCsvRow } from '../services/etl/schemas';
import { NodeType, type RiskNode } from '../types';

const H = vi.hoisted(() => ({
  selectedProject: { id: 'proj-A', name: 'Faena A' } as { id: string; name: string } | null,
  nodes: [] as Array<Record<string, unknown> | RiskNode>,
  addNode: vi.fn(),
  addConnection: vi.fn(),
  generateActionPlan: vi.fn(),
  logAuditAction: vi.fn(),
  lastCsvModalProps: null as null | {
    entityType: string;
    projectId: string | null;
    liveExportRows?: FindingCsvRow[];
    onImportRows?: (
      rows: FindingCsvRow[],
    ) => Promise<{ written: number; failed: number; rowErrors?: Array<{ row: number; reason: string }> }>;
  },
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
  CsvImportExportModal: (props: {
    entityType: string;
    projectId: string | null;
    liveExportRows?: FindingCsvRow[];
    onImportRows?: (
      rows: FindingCsvRow[],
    ) => Promise<{ written: number; failed: number; rowErrors?: Array<{ row: number; reason: string }> }>;
  }) => {
    H.lastCsvModalProps = props;
    return null;
  },
}));

beforeEach(() => {
  H.selectedProject = { id: 'proj-A', name: 'Faena A' };
  H.lastCsvModalProps = null;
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
    H.addNode.mockResolvedValue(null);

    const { rerender } = render(<Findings />);
    fireEvent.click(screen.getByText('findings.ai_plan'));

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

    expect(H.addNode).toHaveBeenCalledTimes(2);
    for (const call of H.addNode.mock.calls) {
      expect((call[0] as { projectId: string }).projectId).toBe('proj-A');
    }
    expect(H.addConnection).not.toHaveBeenCalled();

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

describe('<Findings /> — P158-03 unknown status/severity normalization & closed metrics', () => {
  it('normalizeFindingStatus & normalizeFindingSeverity classify edge cases accurately', () => {
    expect(normalizeFindingStatus(undefined)).toBe('unknown');
    expect(normalizeFindingStatus('')).toBe('unknown');
    expect(normalizeFindingStatus('approved')).toBe('unknown');
    expect(normalizeFindingStatus('abierto')).toBe('open');
    expect(normalizeFindingStatus('Abierto')).toBe('open');
    expect(normalizeFindingStatus('pendiente')).toBe('open');
    expect(normalizeFindingStatus('cerrado')).toBe('resolved');
    expect(normalizeFindingStatus('completed')).toBe('resolved');

    expect(normalizeFindingSeverity(undefined)).toBe('unknown');
    expect(normalizeFindingSeverity('Crítica')).toBe('critical');
    expect(normalizeFindingSeverity('Alta')).toBe('high');
  });

  it('renders missing/approved status as neutral "Por revisar" (never green) and closes total === open + resolved + unknown', () => {
    H.nodes = [
      {
        id: 'f-empty',
        type: NodeType.FINDING,
        title: 'Hallazgo Vision sin metadata',
        description: 'Generado por VisionAnalyzer',
        projectId: 'proj-A',
        createdAt: '2026-06-01T10:00:00.000Z',
        metadata: {},
      },
      {
        id: 'f-approved',
        type: NodeType.FINDING,
        title: 'Sismo EvacuationRoutes',
        description: 'status approved + criticidad Alta',
        projectId: 'proj-A',
        createdAt: '2026-06-01T10:05:00.000Z',
        metadata: { status: 'approved', criticidad: 'Alta' },
      },
      {
        id: 'f-open',
        type: NodeType.FINDING,
        title: 'Hallazgo abierto minúscula',
        description: 'Abierto',
        projectId: 'proj-A',
        createdAt: '2026-06-01T10:10:00.000Z',
        metadata: { status: 'abierto', severity: 'Crítica' },
      },
      {
        id: 'f-closed',
        type: NodeType.FINDING,
        title: 'Hallazgo cerrado',
        description: 'Resuelto',
        projectId: 'proj-A',
        createdAt: '2026-06-01T10:15:00.000Z',
        metadata: { status: 'cerrado', severity: 'Baja' },
      },
    ];

    render(<Findings />);

    expect(screen.getByText('Hallazgo Vision sin metadata')).toBeInTheDocument();

    const emptyBadge = screen.getByTestId('finding-status-f-empty');
    expect(emptyBadge.getAttribute('data-status')).toBe('unknown');
    expect(emptyBadge.textContent).toBe('Por revisar');
    expect(emptyBadge.className).not.toContain('emerald');
    const emptySev = screen.getByTestId('finding-severity-f-empty');
    expect(emptySev.className).not.toContain('rose');
    expect(emptySev.className).not.toContain('amber');

    const approvedBadge = screen.getByTestId('finding-status-f-approved');
    expect(approvedBadge.getAttribute('data-status')).toBe('unknown');
    expect(approvedBadge.className).not.toContain('emerald');
    expect(screen.getByTestId('finding-severity-f-approved').className).toContain('amber');

    const openBadge = screen.getByTestId('finding-status-f-open');
    expect(openBadge.getAttribute('data-status')).toBe('open');
    expect(openBadge.className).toContain('amber');
    const closedBadge = screen.getByTestId('finding-status-f-closed');
    expect(closedBadge.getAttribute('data-status')).toBe('resolved');
    expect(closedBadge.className).toContain('emerald');

    const total = Number(screen.getByTestId('findings-stat-total').textContent?.match(/\d+/)?.[0]);
    const open = Number(screen.getByTestId('findings-stat-open').textContent?.match(/\d+/)?.[0]);
    const resolved = Number(screen.getByTestId('findings-stat-resolved').textContent?.match(/\d+/)?.[0]);
    const unknown = Number(screen.getByTestId('findings-stat-unknown').textContent?.match(/\d+/)?.[0]);
    expect(total).toBe(4);
    expect(open).toBe(1);
    expect(resolved).toBe(1);
    expect(unknown).toBe(2);
    expect(total).toBe(open + resolved + unknown);
  });
});

describe('<Findings /> — P158-02 CSV import/export against canonical nodes (NodeType.FINDING)', () => {
  it('imports 2 CSV rows via useRiskEngine().addNode (NodeType.FINDING) and counts addNode -> null as failed', async () => {
    const adapter = getAdapter('findings');
    const csv = [
      'title,description,severity,status,category,location',
      'Cable pelado,Aislación dañada en tablero,Crítica,Abierto,Eléctrico,Sala 2',
      'Piso húmedo,Fuga en válvula de agua,Media,Cerrado,Locativo,Bodega',
    ].join('\n');
    const parsed = adapter.parse(csv);
    expect(parsed.errors).toEqual([]);
    expect(parsed.success).toHaveLength(2);

    H.addNode
      .mockResolvedValueOnce({ id: 'n-csv-1', projectId: 'proj-A' })
      .mockResolvedValueOnce(null);

    render(<Findings />);
    expect(H.lastCsvModalProps?.onImportRows).toBeTypeOf('function');

    const stats = await H.lastCsvModalProps!.onImportRows!(parsed.success);
    expect(stats.written).toBe(1);
    expect(stats.failed).toBe(1);
    expect(H.addNode).toHaveBeenCalledTimes(2);
    expect(H.addNode.mock.calls[0][0]).toMatchObject({
      type: NodeType.FINDING,
      title: 'Cable pelado',
      projectId: 'proj-A',
      metadata: expect.objectContaining({
        severity: 'Crítica',
        status: 'Abierto',
        category: 'Eléctrico',
        location: 'Sala 2',
      }),
    });
  });

  it('roundtrips findingsRowToRiskNode -> list -> riskNodeToFindingsRow -> CSV export cleanly', () => {
    const row: FindingCsvRow = {
      title: 'Extintor vencido',
      description: 'Manómetro en zona roja',
      severity: 'Alta',
      status: 'Abierto',
      category: 'Incendio',
      location: 'Pasillo B',
      createdAt: '2026-06-10',
    };
    const nodeDraft = findingsRowToRiskNode(row, 'proj-A');
    const persistedNode: RiskNode = {
      ...nodeDraft,
      id: 'n-roundtrip-1',
      createdAt: '2026-06-10',
      updatedAt: '2026-06-10',
    };

    H.nodes = [persistedNode];
    render(<Findings />);

    // Imported node is immediately visible in list and liveExportRows.
    expect(screen.getByText('Extintor vencido')).toBeInTheDocument();
    expect(H.lastCsvModalProps?.liveExportRows).toHaveLength(1);

    const adapter = getAdapter('findings');
    const csvOut = adapter.serialize(H.lastCsvModalProps!.liveExportRows!);
    const reparsed = adapter.parse(csvOut);
    expect(reparsed.errors).toEqual([]);
    expect(reparsed.success[0]).toMatchObject({
      title: 'Extintor vencido',
      description: 'Manómetro en zona roja',
      severity: 'Alta',
      status: 'Abierto',
      category: 'Incendio',
      location: 'Pasillo B',
    });

    // Direct helper check
    expect(riskNodeToFindingsRow(persistedNode)).toMatchObject({
      title: 'Extintor vencido',
      severity: 'Alta',
      status: 'Abierto',
    });
  });
});

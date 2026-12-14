// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { RiskControlSuggestionsCard } from './RiskControlSuggestionsCard';
import { NodeType, type RiskNode, type Worker } from '../../types';

const mockApiAuthHeaders = vi.fn<() => Promise<Record<string, string>>>();
vi.mock('../../lib/apiAuth', () => ({
  apiAuthHeaders: () => mockApiAuthHeaders(),
}));

function makeRiskNode(overrides: Partial<RiskNode> = {}): RiskNode {
  return {
    id: 'risk-1',
    type: NodeType.RISK,
    title: 'Trabajo en altura sobre andamio',
    description: 'Andamio nivel 3',
    tags: ['altura'],
    metadata: {},
    connections: [],
    projectId: 'proj-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeWorker(overrides: Partial<Worker> = {}): Worker {
  return {
    id: 'w-1',
    name: 'Camila Rojas',
    role: 'operario',
    email: 'camila@example.cl',
    status: 'active',
    joinedAt: '2026-01-01',
    certifications: [],
    ...overrides,
  };
}

describe('RiskControlSuggestionsCard', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    mockApiAuthHeaders.mockReset().mockResolvedValue({ Authorization: 'Bearer test-token' });
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders honest empty state when no project is selected and does not fetch', () => {
    render(<RiskControlSuggestionsCard projectId={null} />);
    expect(screen.getByTestId('risk-control-suggestions-empty-project')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('auto-queries first project risk node and renders EPP, trainings, worker gaps, and advisory badge', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        advisory: true,
        suggestions: [
          {
            fromNodeId: 'risk-1',
            toNodeRef: { kind: 'EPP', label: 'Arnés seguridad' },
            type: 'requires',
            rationale: 'Riesgo de caída de altura — DS 594 art. 53 exige arnés y capacitación específica',
          },
          {
            fromNodeId: 'risk-1',
            toNodeRef: { kind: 'TRAINING', label: 'trabajo_altura_r1' },
            type: 'requires',
            rationale: 'Riesgo de caída de altura — DS 594 art. 53 exige arnés y capacitación específica',
          },
          {
            fromNodeId: 'w-1',
            toNodeRef: { kind: 'TRAINING', label: 'trabajo_altura_r1' },
            type: 'assigned_to',
            rationale: "Trabajador w-1 no tiene training 'trabajo_altura_r1' vigente para este riesgo",
          },
        ],
      }),
    });

    render(
      <RiskControlSuggestionsCard
        projectId="proj-1"
        industry="GP-CONS-RES"
        riskNodes={[makeRiskNode()]}
        workers={[makeWorker()]}
      />,
    );

    expect(screen.getByTestId('risk-control-advisory-badge')).toHaveTextContent(
      /Solo recomendación · No bloquea/i,
    );

    await waitFor(() => {
      expect(screen.getByTestId('risk-suggestion-results')).toBeInTheDocument();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/zettelkasten/risk-control-suggestions');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      projectId: 'proj-1',
      riskType: 'Trabajo en altura sobre andamio',
      industryPrefix: 'GP-CONS',
      riskNodeId: 'risk-1',
      assignedWorkers: [{ uid: 'w-1', activeTrainings: [] }],
    });

    expect(screen.getByTestId('risk-suggestion-epp-list')).toHaveTextContent('Arnés seguridad');
    expect(screen.getByTestId('risk-suggestion-training-list')).toHaveTextContent('trabajo_altura_r1');
    expect(screen.getByTestId('risk-suggestion-worker-gaps')).toHaveTextContent('Camila Rojas');
    expect(screen.getByTestId('risk-suggestion-rationales')).toHaveTextContent('DS 594 art. 53');
  });

  it('allows querying a custom risk type via the form', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        advisory: true,
        suggestions: [
          {
            fromNodeId: 'advisory',
            toNodeRef: { kind: 'EPP', label: 'Mascarilla N95' },
            type: 'requires',
            rationale: 'Exposición a sílice — Protocolo MINSAL exige vigilancia médica + respirador',
          },
        ],
      }),
    });

    render(<RiskControlSuggestionsCard projectId="proj-1" industry="mining" />);

    fireEvent.change(screen.getByTestId('risk-suggestion-input'), {
      target: { value: 'Exposición a sílice' },
    });
    fireEvent.click(screen.getByTestId('risk-suggestion-submit'));

    await waitFor(() => {
      expect(screen.getByTestId('risk-suggestion-epp-list')).toHaveTextContent('Mascarilla N95');
    });
    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({
      projectId: 'proj-1',
      riskType: 'Exposición a sílice',
      industryPrefix: 'GP-MIN',
    });
  });

  it('renders Spanish-CL error via humanErrorMessage without leaking raw codes on API failure', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({ error: 'forbidden' }),
    });

    render(<RiskControlSuggestionsCard projectId="proj-1" riskNodes={[makeRiskNode()]} />);

    const alert = await screen.findByTestId('risk-suggestion-error');
    expect(alert).toHaveTextContent(/No tienes permiso para realizar esta acción/i);
    expect(alert.textContent).not.toContain('http_403');
  });

  it('renders honest empty message when API returns zero suggestions', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ advisory: true, suggestions: [] }),
    });

    render(<RiskControlSuggestionsCard projectId="proj-1" />);

    fireEvent.change(screen.getByTestId('risk-suggestion-input'), {
      target: { value: 'Riesgo menor' },
    });
    fireEvent.click(screen.getByTestId('risk-suggestion-submit'));

    expect(await screen.findByTestId('risk-suggestion-empty')).toBeInTheDocument();
  });

  it('resets state, aborts in-flight fetch, and auto-queries new project when switching projectId', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          advisory: true,
          suggestions: [
            {
              fromNodeId: 'risk-1',
              toNodeRef: { kind: 'EPP', label: 'Arnés seguridad' },
              type: 'requires',
              rationale: 'Trabajo en altura — DS 594',
            },
          ],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          advisory: true,
          suggestions: [
            {
              fromNodeId: 'risk-2',
              toNodeRef: { kind: 'EPP', label: 'Protec. auditivo' },
              type: 'requires',
              rationale: 'Exposición a ruido — DS 594',
            },
          ],
        }),
      });

    const { rerender } = render(
      <RiskControlSuggestionsCard
        projectId="proj-1"
        industry="GP-CONS-RES"
        riskNodes={[makeRiskNode({ id: 'risk-1', title: 'Trabajo en altura', projectId: 'proj-1' })]}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('risk-suggestion-epp-list')).toHaveTextContent('Arnés seguridad');
    });

    rerender(
      <RiskControlSuggestionsCard
        projectId="proj-2"
        industry="GP-MIN-MET"
        riskNodes={[makeRiskNode({ id: 'risk-2', title: 'Exposición a ruido', projectId: 'proj-2' })]}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('risk-suggestion-epp-list')).toHaveTextContent('Protec. auditivo');
    });

    expect(screen.getByTestId('risk-suggestion-epp-list')).not.toHaveTextContent('Arnés seguridad');
    expect((screen.getByTestId('risk-suggestion-input') as HTMLInputElement).value).toBe(
      'Exposición a ruido',
    );
  });

  it('does not overwrite cleared input or re-fetch when user clears custom query', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        advisory: true,
        suggestions: [
          {
            fromNodeId: 'risk-1',
            toNodeRef: { kind: 'EPP', label: 'Arnés seguridad' },
            type: 'requires',
            rationale: 'Trabajo en altura — DS 594',
          },
        ],
      }),
    });

    render(
      <RiskControlSuggestionsCard
        projectId="proj-1"
        riskNodes={[makeRiskNode({ id: 'risk-1', title: 'Trabajo en altura' })]}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('risk-suggestion-results')).toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const input = screen.getByTestId('risk-suggestion-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '' } });
    expect(input.value).toBe('');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

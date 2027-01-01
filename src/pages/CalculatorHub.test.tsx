// @vitest-environment jsdom
//
// Audit-P07 — CalculatorHub integration tests.
//
// Verifica que:
//   1. Montar CalculatorHub y cambiar entre los 5 tabs NO llama a
//      writeNodesDebounced automáticamente (sin contaminación de nodos default).
//   2. La persistencia ocurre únicamente tras acción explícita del usuario
//      ("Registrar en grafo"), y se resetea si cambian los inputs.
//   3. En modo invitado/demo (user: null) los botones quedan deshabilitados
//      y nunca se encolan escrituras.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';
import { NodeType, type RiskNode } from '../types';

// Mocks ────────────────────────────────────────────────────────────────────

const writeNodesDebouncedMock = vi.fn();
const firebaseContextMock = vi.hoisted(() => ({
  useFirebase: vi.fn(),
}));
vi.mock('../services/zettelkasten/persistence/writeNode', () => ({
  writeNodesDebounced: (...args: unknown[]) => writeNodesDebouncedMock(...args),
}));

vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => firebaseContextMock.useFirebase(),
}));

let mockRiskNodes: RiskNode[] = [];
vi.mock('../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({ nodes: mockRiskNodes }),
}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({
    selectedProject: { id: 'proj-test-1', name: 'Test', createdBy: 'u1' },
  }),
}));

// Stub framer-motion / lucide is fine to render; cite uses pure data.
import { CalculatorHub, summarizeCalculatorHubZkNodes } from './CalculatorHub';

function makeCalcZkNode(
  id: string,
  projectId: string,
  canonicalKind: string,
  useSourceType = false,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.RISK,
    title: id,
    description: '',
    tags: [],
    connections: [],
    metadata: useSourceType ? { sourceType: canonicalKind } : { canonicalKind },
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
  };
}

beforeEach(() => {
  writeNodesDebouncedMock.mockClear();
  mockRiskNodes = [];
  firebaseContextMock.useFirebase.mockReturnValue({ user: { uid: 'u1' } });
});

afterEach(() => {
  cleanup();
});

function clickTab(container: HTMLElement, key: string) {
  const btn = container.querySelector<HTMLButtonElement>(`[data-testid="tab-${key}"]`);
  if (!btn) throw new Error(`tab ${key} not found`);
  fireEvent.click(btn);
}

describe('CalculatorHub — Audit-P07 explicit persistence guard', () => {
  it('does NOT auto-persist Bernoulli nodes on mount or across any tab switch', () => {
    const { container } = render(<CalculatorHub />);
    for (const tabKey of ['hydraulics', 'structural', 'aero', 'engineering', 'atmospheres']) {
      clickTab(container, tabKey);
    }
    expect(writeNodesDebouncedMock).not.toHaveBeenCalled();
  });
});

describe('CalculatorHub — gas dispersion calc', () => {
  it('renders plumeflow-alert + plume zone nodes and persists ONLY after explicit click, resetting on input change', () => {
    const { container, getByTestId } = render(<CalculatorHub />);
    const rateInput = getByTestId('gd-rate') as HTMLInputElement;
    expect(rateInput).toBeTruthy();

    // No auto-persistence on mount
    expect(writeNodesDebouncedMock).not.toHaveBeenCalled();

    const persistBtn = getByTestId('calc-persist-gas-dispersion') as HTMLButtonElement;
    expect(persistBtn.disabled).toBe(false);
    expect(persistBtn.textContent).toContain('Registrar en grafo');

    fireEvent.click(persistBtn);
    expect(writeNodesDebouncedMock).toHaveBeenCalledTimes(1);
    const types = writeNodesDebouncedMock.mock.calls.flatMap((c) =>
      Array.isArray(c[0]) ? c[0].map((n: { type?: string }) => n?.type) : [],
    );
    expect(types).toContain('plumeflow-alert');
    expect(types).toContain('gas-dispersion-plume');
    expect(types).toContain('plume-zone-orange');
    expect(writeNodesDebouncedMock.mock.calls[0][1]).toEqual({ projectId: 'proj-test-1' });
    expect(persistBtn.textContent).toContain('Registrado en grafo');

    // Changing input resets persisted indicator without auto-writing
    fireEvent.change(rateInput, { target: { value: '0.8' } });
    expect(persistBtn.textContent).toContain('Registrar en grafo');
    expect(writeNodesDebouncedMock).toHaveBeenCalledTimes(1);

    // Prevent unused variable warning
    expect(container).toBeTruthy();
  });
});

describe('CalculatorHub — dike hydrostatic calc', () => {
  it('persists dike anomaly + piezometer nodes only after explicit click', () => {
    const { container, getByTestId } = render(<CalculatorHub />);
    clickTab(container, 'hydraulics');

    expect(getByTestId('dk-rho')).toBeTruthy();
    expect(writeNodesDebouncedMock).not.toHaveBeenCalled();

    fireEvent.click(getByTestId('calc-persist-dike'));
    expect(writeNodesDebouncedMock).toHaveBeenCalledTimes(1);
    const types = writeNodesDebouncedMock.mock.calls.flatMap((c) =>
      Array.isArray(c[0]) ? c[0].map((n: { type?: string }) => n?.type) : [],
    );
    expect(types).toContain('damflow-alert');
    expect(types).toContain('piezometer-anomaly');
    expect(writeNodesDebouncedMock.mock.calls[0][1]).toEqual({ projectId: 'proj-test-1' });
  });
});

describe('CalculatorHub — scaffold wind suction calc', () => {
  it('persists uplift-alert node only after explicit click', () => {
    const { container, getByTestId } = render(<CalculatorHub />);
    clickTab(container, 'structural');

    expect(getByTestId('sc-area')).toBeTruthy();
    expect(writeNodesDebouncedMock).not.toHaveBeenCalled();

    fireEvent.click(getByTestId('calc-persist-scaffold'));
    const calls = writeNodesDebouncedMock.mock.calls
      .filter((c) => c[0]?.[0]?.type === 'uplift-alert');
    expect(calls.length).toBe(1);
    expect(calls[0][1]).toEqual({ projectId: 'proj-test-1' });
  });
});

describe('CalculatorHub — engineering panels explicit persistence', () => {
  it('does not auto-persist on engineering tab mount and persists only on button click', () => {
    const { container } = render(<CalculatorHub />);
    clickTab(container, 'engineering');
    expect(writeNodesDebouncedMock).not.toHaveBeenCalled();

    const panelButtons = container.querySelectorAll<HTMLButtonElement>('[data-testid^="panel-persist-"]');
    expect(panelButtons.length).toBeGreaterThanOrEqual(1);
    fireEvent.click(panelButtons[0]);
    expect(writeNodesDebouncedMock).toHaveBeenCalledTimes(1);
    expect(writeNodesDebouncedMock.mock.calls[0][1]).toEqual({ projectId: 'proj-test-1' });
    expect(panelButtons[0].textContent).toContain('Registrado en grafo');
  });
});

describe('CalculatorHub — guest/demo persistence guard', () => {
  it('keeps calculations usable, disables persist buttons, and never queues writes', () => {
    firebaseContextMock.useFirebase.mockReturnValue({ user: null });
    const { container, getByTestId } = render(<CalculatorHub />);

    expect(writeNodesDebouncedMock).not.toHaveBeenCalled();
    const gasBtn = getByTestId('calc-persist-gas-dispersion') as HTMLButtonElement;
    expect(gasBtn.disabled).toBe(true);
    fireEvent.click(gasBtn);
    expect(writeNodesDebouncedMock).not.toHaveBeenCalled();

    clickTab(container, 'engineering');
    const panelButtons = container.querySelectorAll<HTMLButtonElement>('[data-testid^="panel-persist-"]');
    for (const btn of Array.from(panelButtons)) {
      expect(btn.disabled).toBe(true);
      fireEvent.click(btn);
    }
    expect(writeNodesDebouncedMock).not.toHaveBeenCalled();
  });
});

describe('CalculatorHub — ZK summary receiver', () => {
  it('hides calculator-hub-zk-summary when there are no matching ZK nodes', () => {
    mockRiskNodes = [makeCalcZkNode('n-other', 'proj-test-1', 'near-miss')];
    const { queryByTestId } = render(<CalculatorHub />);
    expect(queryByTestId('calculator-hub-zk-summary')).toBeNull();
  });

  it('renders calculator-hub-zk-summary with alias resolution and project isolation', () => {
    mockRiskNodes = [
      makeCalcZkNode('b1', 'proj-test-1', 'hidrante-pressure'),
      makeCalcZkNode('g1', 'proj-test-1', 'piezometer-anomaly'),
      makeCalcZkNode('g2', 'proj-test-1', 'seepage-zone', true),
      makeCalcZkNode('a1', 'proj-test-1', 'altitude-hypoxia-risk'),
      makeCalcZkNode('x1', 'proj-other', 'slope-instability'),
    ];
    const { getByTestId } = render(<CalculatorHub />);
    const strip = getByTestId('calculator-hub-zk-summary');
    expect(strip.textContent).toContain('Alertas Bernoulli: 1');
    expect(strip.textContent).toContain('Geotecnia: 2');
    expect(strip.textContent).toContain('Atmósfera/Altura: 1');
  });

  it('summarizeCalculatorHubZkNodes returns zeros without projectId and ignores unrelated kinds', () => {
    const nodes = [
      makeCalcZkNode('b1', 'proj-test-1', 'uplift-alert'),
      makeCalcZkNode('u1', 'proj-test-1', 'permit-issued'),
    ];
    expect(summarizeCalculatorHubZkNodes(nodes, null)).toEqual({
      bernoulliAlerts: 0,
      geotech: 0,
      atmosphere: 0,
      total: 0,
    });
    expect(summarizeCalculatorHubZkNodes(nodes, 'proj-test-1')).toEqual({
      bernoulliAlerts: 1,
      geotech: 0,
      atmosphere: 0,
      total: 1,
    });
  });
});

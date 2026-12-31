// @vitest-environment jsdom
//
// Sprint 29 Bucket AA F-A — CalculatorHub integration tests.
//
// Verifica para 3 calculadoras (gasDispersion, dikeHydrostatic, scaffoldWindSuction)
// que un input válido por defecto genera output renderizado y que
// writeNodesDebounced es llamado al menos 1 vez con el nodo persistible.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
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
  btn.click();
}

describe('CalculatorHub — gas dispersion calc', () => {
  it('renders plumeflow-alert + plume zone nodes and persists via writeNodesDebounced', async () => {
    const { container } = render(<CalculatorHub />);
    // Default tab = atmospheres → GasDispersionCalc rendered with defaults
    // that emit a critical node (releaseRate 0.5, IDLH 30, stab F, wind 10).
    // The card has testid calc-card-EMERGENCY_PREPAREDNESS — but several calcs
    // share that controlId; we instead look for the dispersion-specific input.
    const rateInput = container.querySelector('[data-testid="gd-rate"]');
    expect(rateInput).toBeTruthy();

    // Allow effects to flush
    await Promise.resolve();
    expect(writeNodesDebouncedMock).toHaveBeenCalled();
    // Flatten all persisted node batches across cards.
    const types = writeNodesDebouncedMock.mock.calls.flatMap((c) =>
      Array.isArray(c[0]) ? c[0].map((n: { type?: string }) => n?.type) : [],
    );
    expect(types).toContain('plumeflow-alert');
    expect(types).toContain('gas-dispersion-plume');
    expect(types).toContain('plume-zone-orange');
  });
});

describe('CalculatorHub — dike hydrostatic calc', () => {
  it('renders dike anomaly + piezometer nodes when piezometers under-read and persists', async () => {
    writeNodesDebouncedMock.mockClear();
    const { container } = render(<CalculatorHub />);
    clickTab(container, 'hydraulics');
    await Promise.resolve();

    expect(container.querySelector('[data-testid="dk-rho"]')).toBeTruthy();
    // Defaults emit a damflow-alert + piezometer-anomaly (depth1=10, p1=80kPa < ρgh).
    const types = writeNodesDebouncedMock.mock.calls.flatMap((c) =>
      Array.isArray(c[0]) ? c[0].map((n: { type?: string }) => n?.type) : [],
    );
    expect(types).toContain('damflow-alert');
    expect(types).toContain('piezometer-anomaly');
  });
});

describe('CalculatorHub — scaffold wind suction calc', () => {
  it('renders uplift-alert node and persists once per render', async () => {
    writeNodesDebouncedMock.mockClear();
    const { container } = render(<CalculatorHub />);
    clickTab(container, 'structural');
    await Promise.resolve();

    expect(container.querySelector('[data-testid="sc-area"]')).toBeTruthy();
    // Defaults: areaM2=50, cp=-1.5, wind=90 km/h → uplift-alert node emitted.
    const calls = writeNodesDebouncedMock.mock.calls
      .filter((c) => c[0]?.[0]?.type === 'uplift-alert');
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls[0][1]).toEqual({ projectId: 'proj-test-1' });
  });
});

describe('CalculatorHub — guest/demo persistence guard', () => {
  it('keeps calculations usable without queueing Zettelkasten writes', async () => {
    firebaseContextMock.useFirebase.mockReturnValue({ user: null });
    render(<CalculatorHub />);
    await Promise.resolve();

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

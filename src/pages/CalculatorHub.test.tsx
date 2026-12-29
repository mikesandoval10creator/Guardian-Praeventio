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

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({
    selectedProject: { id: 'proj-test-1', name: 'Test', createdBy: 'u1' },
  }),
}));

// Stub framer-motion / lucide is fine to render; cite uses pure data.
import { CalculatorHub } from './CalculatorHub';

beforeEach(() => {
  writeNodesDebouncedMock.mockClear();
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

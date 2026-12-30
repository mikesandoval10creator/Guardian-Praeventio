// @vitest-environment jsdom
//
// Phase 5 "make real" — verifies Assets surfaces the previously-orphaned
// EquipmentAdminPanel via a tab (it had NO import → was unreachable). The heavy
// children are mocked to sentinels so this test pins the WIRING (import + tab
// switch + conditional render), not their internals.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import type { ReactNode } from 'react';
import { NodeType, type RiskNode } from '../types';

let selected: { id: string; name: string } | null = { id: 'proj-1', name: 'Faena Norte' };
let riskNodes: RiskNode[] = [];

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: selected }),
}));

vi.mock('../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({ nodes: riskNodes }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_k: string, d?: string) => d ?? _k }),
}));

vi.mock('framer-motion', () => ({
  motion: { div: ({ children }: { children: ReactNode }) => <div>{children}</div> },
}));

vi.mock('../hooks/useEquipment', () => ({
  useEquipment: () => ({ data: { equipment: [] }, loading: false, error: null, refetch: () => {} }),
}));

vi.mock('../components/equipment/EquipmentQRScannerEntry', () => ({
  EquipmentQRScannerEntry: ({ projectId }: { projectId: string }) => (
    <div data-testid="equipment-qr-scanner-entry" data-project-id={projectId} />
  ),
}));

vi.mock('../components/projects/MaquinariaManager', () => ({
  MaquinariaManager: ({ projectId }: { projectId: string }) => (
    <div data-testid="maquinaria">MAQUINARIA::{projectId}</div>
  ),
}));

vi.mock('../components/equipment/EquipmentAdminPanel', () => ({
  EquipmentAdminPanel: ({ projectId }: { projectId: string }) => (
    <div data-testid="equipos">EQUIPOS::{projectId}</div>
  ),
}));

import { Assets, summarizeAssetZkNodes } from './Assets';

function makeZkNode(id: string, projectId: string, canonicalKind: string, useSourceType = false): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.ASSET,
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
  cleanup();
  selected = { id: 'proj-1', name: 'Faena Norte' };
  riskNodes = [];
});

describe('<Assets /> — orphan EquipmentAdminPanel wiring', () => {
  it('renders Maquinaria, Equipos and Inspección QR tabs', () => {
    render(<Assets />);
    expect(screen.getByRole('button', { name: /Maquinaria/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Equipos/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Inspección QR/i })).toBeTruthy();
  });

  it('defaults to Maquinaria; switching to Equipos mounts EquipmentAdminPanel', () => {
    render(<Assets />);
    // Default tab.
    expect(screen.getByTestId('maquinaria').textContent).toContain('proj-1');
    expect(screen.queryByTestId('equipos')).toBeNull();
    // Switch tabs → the orphan is now reachable and receives the projectId.
    fireEvent.click(screen.getByRole('button', { name: /Equipos/i }));
    expect(screen.getByTestId('equipos').textContent).toContain('proj-1');
    expect(screen.queryByTestId('maquinaria')).toBeNull();
  });

  it('mounts the QR inspection entry with the selected project', () => {
    render(<Assets />);
    fireEvent.click(screen.getByRole('button', { name: /Inspección QR/i }));
    expect(screen.getByTestId('equipment-qr-scanner-entry').getAttribute('data-project-id')).toBe(
      'proj-1',
    );
  });

  it('shows the select-a-project empty state when no project is selected', () => {
    selected = null;
    render(<Assets />);
    expect(screen.queryByRole('button', { name: /Equipos/i })).toBeNull();
    expect(screen.getByText(/Selecciona un Proyecto/i)).toBeTruthy();
  });

  it('hides assets-zk-summary when there are no matching ZK nodes', () => {
    riskNodes = [makeZkNode('n-other', 'proj-1', 'near-miss')];
    render(<Assets />);
    expect(screen.queryByTestId('assets-zk-summary')).toBeNull();
  });

  it('renders assets-zk-summary with counts isolated to the selected project', () => {
    riskNodes = [
      makeZkNode('a1', 'proj-1', 'asset-grua-horquilla'),
      makeZkNode('a2', 'proj-1', 'asset-excavadora', true),
      makeZkNode('b1', 'proj-1', 'beacon-ble-fixed'),
      makeZkNode('c1', 'proj-1', 'check-list-pre-uso'),
      makeZkNode('a-other', 'proj-2', 'asset-camion-tolva'),
    ];
    render(<Assets />);
    const strip = screen.getByTestId('assets-zk-summary');
    expect(strip.textContent).toContain('Activos: 2');
    expect(strip.textContent).toContain('Beacons BLE: 1');
    expect(strip.textContent).toContain('Checklists pre-uso: 1');
  });
});

describe('summarizeAssetZkNodes', () => {
  it('returns zeros when projectId is missing', () => {
    const nodes = [makeZkNode('a1', 'proj-1', 'asset-excavadora')];
    expect(summarizeAssetZkNodes(nodes, null)).toEqual({
      assets: 0,
      beacons: 0,
      preUseChecks: 0,
      total: 0,
    });
  });

  it('counts asset-*, beacon-ble-* and check-list-pre-uso per project and ignores unrelated kinds', () => {
    const nodes = [
      makeZkNode('a1', 'proj-1', 'asset-excavadora'),
      makeZkNode('b1', 'proj-1', 'beacon-ble-worker'),
      makeZkNode('c1', 'proj-1', 'check-list-pre-uso', true),
      makeZkNode('u1', 'proj-1', 'permit-issued'),
      makeZkNode('x1', 'proj-2', 'check-list-pre-uso'),
    ];
    expect(summarizeAssetZkNodes(nodes, 'proj-1')).toEqual({
      assets: 1,
      beacons: 1,
      preUseChecks: 1,
      total: 3,
    });
  });
});

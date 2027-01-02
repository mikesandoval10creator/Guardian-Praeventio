// SPDX-License-Identifier: MIT
// §6-bis — Unit & catalog integration tests for Artemis ZK Test Map.

import { describe, it, expect } from 'vitest';
import {
  extractZkTestIdsFromSource,
  buildArtemisZkTestMap,
  deriveCausalSmokePlan,
  type ZkCatalogNodeRef,
  type PageTestIdIndex,
} from './artemisTestMap.js';
import { ALL_FAMILY_NODES } from './families/index.js';

describe('§6-bis — Artemis ZK Test Map', () => {
  it('extracts deduplicated summary and action data-testids from TSX source', () => {
    const sample = `
      <div data-testid="loto-zk-summary">
        <button data-testid="loto-zk-action-hv-auths">AT/MT</button>
        <button data-testid="loto-zk-action-permits">Permisos</button>
        <button data-testid="loto-zk-action-permits">Duplicado</button>
        <button data-testid="unrelated-button">Ignorar</button>
      </div>
    `;
    expect(extractZkTestIdsFromSource(sample)).toEqual({
      summaryTestIds: ['loto-zk-summary'],
      actionTestIds: ['loto-zk-action-hv-auths', 'loto-zk-action-permits'],
    });
  });

  it('builds a deterministic test map joining consumerHints with page anchors', () => {
    const nodes: ZkCatalogNodeRef[] = [
      {
        id: 'permit-aislamiento-loto',
        consumerHints: ['src/pages/Loto.tsx', 'src/services/orchestratorService.ts'],
      },
      {
        id: 'sif-precursor',
        consumerHints: ['src/pages/SifPrecursors.tsx', 'src/pages/Unindexed.tsx'],
      },
      {
        id: 'near-miss',
        consumerHints: ['src/pages/SafetyTalks.tsx'],
      },
    ];
    const indexes: PageTestIdIndex[] = [
      {
        pageFile: 'src/pages/Loto.tsx',
        summaryTestIds: ['loto-zk-summary'],
        actionTestIds: ['loto-zk-action-permits', 'loto-zk-action-hv-auths'],
      },
      {
        pageFile: 'src/pages/SifPrecursors.tsx',
        summaryTestIds: ['sif-precursors-zk-summary'],
        actionTestIds: [],
      },
      {
        pageFile: 'src/pages/SafetyTalks.tsx',
        summaryTestIds: ['safety-talks-zk-summary'],
        actionTestIds: ['safety-talks-zk-action-near-miss'],
      },
    ];

    const map = buildArtemisZkTestMap(nodes, indexes);
    expect(map.totalCatalogNodes).toBe(3);
    expect(map.mappedPageCount).toBe(3);
    expect(map.actionablePageCount).toBe(2);
    expect(map.mappedNodeCount).toBe(3);
    expect(map.pages.map((p) => p.pageFile)).toEqual([
      'src/pages/Loto.tsx',
      'src/pages/SafetyTalks.tsx',
      'src/pages/SifPrecursors.tsx',
    ]);
    expect(map.pages[0].actionable).toBe(true);
    expect(map.pages[2].actionable).toBe(false);
  });

  it('derives an ordered, deduplicated Artemis smoke plan from a Z5 causal chain', () => {
    const map = buildArtemisZkTestMap(
      [
        { id: 'control-critico', consumerHints: ['src/pages/CriticalControlsView.tsx'] },
        { id: 'sif-precursor', consumerHints: ['src/pages/SifPrecursors.tsx'] },
        { id: 'near-miss', consumerHints: ['src/pages/SafetyTalks.tsx'] },
        { id: 'lesson-learned', consumerHints: ['src/pages/SafetyTalks.tsx'] },
      ],
      [
        {
          pageFile: 'src/pages/CriticalControlsView.tsx',
          summaryTestIds: ['critical-controls-zk-summary'],
          actionTestIds: ['critical-controls-zk-action-iper'],
        },
        {
          pageFile: 'src/pages/SifPrecursors.tsx',
          summaryTestIds: ['sif-precursors-zk-summary'],
          actionTestIds: ['sif-precursors-zk-action-precursors'],
        },
        {
          pageFile: 'src/pages/SafetyTalks.tsx',
          summaryTestIds: ['safety-talks-zk-summary'],
          actionTestIds: ['safety-talks-zk-action-near-miss'],
        },
      ],
    );

    const plan = deriveCausalSmokePlan(
      ['control-critico', 'sif-precursor', 'near-miss', 'lesson-learned'],
      map,
    );
    expect(plan.map((p) => p.pageFile)).toEqual([
      'src/pages/CriticalControlsView.tsx',
      'src/pages/SifPrecursors.tsx',
      'src/pages/SafetyTalks.tsx',
    ]);
  });

  it('maps real ALL_FAMILY_NODES entries deterministically', () => {
    const samplePages: PageTestIdIndex[] = [
      {
        pageFile: 'src/pages/Analytics.tsx',
        summaryTestIds: ['analytics-zk-summary'],
        actionTestIds: [],
      },
      {
        pageFile: 'src/pages/Loto.tsx',
        summaryTestIds: ['loto-zk-summary'],
        actionTestIds: ['loto-zk-action-permits'],
      },
    ];

    const first = buildArtemisZkTestMap(ALL_FAMILY_NODES, samplePages);
    const second = buildArtemisZkTestMap(ALL_FAMILY_NODES, samplePages);
    expect(first).toEqual(second);
    expect(first.totalCatalogNodes).toBeGreaterThan(400);
    expect(first.mappedPageCount).toBeGreaterThanOrEqual(1);
  });
});

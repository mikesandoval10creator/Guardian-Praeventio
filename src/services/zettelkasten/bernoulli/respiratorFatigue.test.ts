import { describe, it, expect } from 'vitest';
import { generateFatigueAlertNode, generateRespiratorFatigueNode } from './respiratorFatigue';

describe('generateRespiratorFatigueNode (NIOSH 42 CFR Part 84)', () => {
  it('returns node when high flow (workload) exceeds N95 max drop', () => {
    const node = generateRespiratorFatigueNode(
      { id: 'w-1', breathingFlowM3S: 0.002 }, // heavy workload
      { id: 'n95-A', filterResistancePaSPerM3: 800, maxPressureDropPa: 1.0 },
      { temperatureC: 35 },
    );
    // Δp = 800 * 0.002 * 1.2 = 1.92 Pa > 1.0
    expect(node).not.toBeNull();
    expect(node?.type).toBe('respirator-alert');
    expect(node?.metadata.legacyGeneratorType).toBe('respirator-fatigue');
  });

  it('returns null at resting flow well within NIOSH limit', () => {
    const node = generateRespiratorFatigueNode(
      { id: 'w-2', breathingFlowM3S: 0.001 },
      { id: 'n95-B', filterResistancePaSPerM3: 800, maxPressureDropPa: 343 },
      { temperatureC: 22 },
    );
    expect(node).toBeNull();
  });
});

describe('generateFatigueAlertNode (PR F9-5, zero PII)', () => {
  it('emits high fatigue-alert when ratio >= 1.5 and critical when ratio >= 2.0', () => {
    const high = generateFatigueAlertNode(
      { id: 'w-1', breathingFlowM3S: 0.002 },
      { id: 'n95-A', filterResistancePaSPerM3: 800, maxPressureDropPa: 1.0 },
      { temperatureC: 35 }, // 1.92 / 1.0 = 1.92
    );
    expect(high?.type).toBe('fatigue-alert');
    expect(high?.severity).toBe('high');
    expect(high?.connections).toEqual(['n95-A']);
    expect(high?.description).not.toContain('w-1');

    const critical = generateFatigueAlertNode(
      { id: 'w-1', breathingFlowM3S: 0.003 },
      { id: 'n95-A', filterResistancePaSPerM3: 800, maxPressureDropPa: 1.0 },
      { temperatureC: 35 }, // 2.88 / 1.0 = 2.88
    );
    expect(critical?.type).toBe('fatigue-alert');
    expect(critical?.severity).toBe('critical');
  });

  it('returns null below sustained fatigue threshold', () => {
    const node = generateFatigueAlertNode(
      { id: 'w-2', breathingFlowM3S: 0.001 },
      { id: 'n95-B', filterResistancePaSPerM3: 800, maxPressureDropPa: 343 },
      { temperatureC: 22 },
    );
    expect(node).toBeNull();
  });
});

// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { generateMicroWindTelemetryNodes } from './microWindEnergy';
import { generatePulmonaryTelemetryNodes } from './pulmonaryAltitude';
import { generateRespiratorTelemetryNodes } from './respiratorFatigue';
import { generateScaffoldUpliftTelemetryNodes } from './scaffoldWindSuction';
import { generateStructuralWindTelemetryNodes } from './structuralWindLoad';

describe('Z2 Lote 3 — Bernoulli telemetry nodes (wind, altitude, respirator)', () => {
  it('emits microwind q-dynamic, dp-static, q-flow and rejects non-finite inputs', () => {
    const nodes = generateMicroWindTelemetryNodes(
      { id: 'pass-1', funnelFactor: 1.5, rotorAreaM2: 0.25 },
      { windKmh: 25 },
    );
    expect(nodes.map((n) => n.type)).toEqual([
      'microwind-q-dynamic',
      'microwind-dp-static',
      'microwind-q-flow',
    ]);
    expect(() =>
      generateMicroWindTelemetryNodes(
        { id: 'pass-1', funnelFactor: Number.NaN, rotorAreaM2: 0.25 },
        { windKmh: 25 },
      ),
    ).toThrow(RangeError);
  });

  it('emits altitude-resp q-dynamic, dp-static, q-flow and rejects non-finite inputs', () => {
    const nodes = generatePulmonaryTelemetryNodes(
      { id: 'worker-1', pefLMin: 420 },
      { masl: 3800 },
      { id: 'mask-1', filterResistancePaSPerM3: 12000, criticalDropPa: 50 },
    );
    expect(nodes.map((n) => n.type)).toEqual([
      'altitude-resp-q-dynamic',
      'altitude-resp-dp-static',
      'altitude-resp-q-flow',
    ]);
    expect(() =>
      generatePulmonaryTelemetryNodes(
        { id: 'worker-1', pefLMin: Number.POSITIVE_INFINITY },
        { masl: 3800 },
        { id: 'mask-1', filterResistancePaSPerM3: 12000, criticalDropPa: 50 },
      ),
    ).toThrow(RangeError);
  });

  it('emits respirator q-dynamic, dp-static, q-flow and rejects non-finite inputs', () => {
    const nodes = generateRespiratorTelemetryNodes(
      { id: 'worker-2', breathingFlowM3S: 0.0015 },
      { id: 'n95-1', filterResistancePaSPerM3: 180000, maxPressureDropPa: 200 },
      { temperatureC: 34 },
    );
    expect(nodes.map((n) => n.type)).toEqual([
      'respirator-q-dynamic',
      'respirator-dp-static',
      'respirator-q-flow',
    ]);
    expect(nodes[0].severity).toBe('high');
    expect(() =>
      generateRespiratorTelemetryNodes(
        { id: 'worker-2', breathingFlowM3S: Number.NaN },
        { id: 'n95-1', filterResistancePaSPerM3: 180000, maxPressureDropPa: 200 },
        { temperatureC: 34 },
      ),
    ).toThrow(RangeError);
  });

  it('emits uplift q-dynamic, dp-static, q-flow and rejects non-finite inputs', () => {
    const nodes = generateScaffoldUpliftTelemetryNodes(
      { id: 'scaf-1', areaM2: 24, pressureCoefficient: -1.3 },
      { windKmh: 72 },
      { ratedCapacityN: 1500, anchorCount: 4 },
    );
    expect(nodes.map((n) => n.type)).toEqual([
      'uplift-q-dynamic',
      'uplift-dp-static',
      'uplift-q-flow',
    ]);
    expect(() =>
      generateScaffoldUpliftTelemetryNodes(
        { id: 'scaf-1', areaM2: 24, pressureCoefficient: Number.NEGATIVE_INFINITY },
        { windKmh: 72 },
        { ratedCapacityN: 1500, anchorCount: 4 },
      ),
    ).toThrow(RangeError);
  });

  it('emits windload q-dynamic, dp-static, q-flow and rejects non-finite inputs', () => {
    const nodes = generateStructuralWindTelemetryNodes(
      { id: 'struct-1', areaM2: 40, pressureCoefficient: 0.8 },
      { windKmh: 90 },
      { maxForceN: 5000 },
    );
    expect(nodes.map((n) => n.type)).toEqual([
      'windload-q-dynamic',
      'windload-dp-static',
      'windload-q-flow',
    ]);
    expect(nodes[0].severity).toBe('high');
    expect(() =>
      generateStructuralWindTelemetryNodes(
        { id: 'struct-1', areaM2: Number.NaN, pressureCoefficient: 0.8 },
        { windKmh: 90 },
        { maxForceN: 5000 },
      ),
    ).toThrow(RangeError);
  });
});

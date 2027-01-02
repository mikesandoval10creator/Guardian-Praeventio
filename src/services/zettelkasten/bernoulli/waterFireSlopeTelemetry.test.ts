// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { generateDikeTelemetryNodes } from './dikeHydrostaticMonitor';
import { generateHidranteTelemetryNodes } from './hidranteFireNetwork';
import { generateMistingTelemetryNodes } from './mistingDustSuppression';
import { generateSlamFlowTelemetryNodes } from './slamPhotogrammetryNode';
import { generateSlopeTelemetryNodes } from './slopeStabilityAfterRain';

describe('Z2 Lote 2 — Bernoulli telemetry nodes (water, fire, misting, SLAM, slope)', () => {
  it('emits damflow q-dynamic, dp-static, q-flow and rejects non-finite inputs', () => {
    const nodes = generateDikeTelemetryNodes(
      { id: 'dike-1', heightM: 20, fluidDensityKgM3: 1500 },
      [{ id: 'piezo-1', depthM: 10, measuredPressurePa: 90000 }],
    );
    expect(nodes.map((n) => n.type)).toEqual([
      'damflow-q-dynamic',
      'damflow-dp-static',
      'damflow-q-flow',
    ]);
    expect(nodes[0].severity).toBe('high');
    expect(() =>
      generateDikeTelemetryNodes(
        { id: 'dike-1', heightM: Number.NaN, fluidDensityKgM3: 1500 },
        [{ id: 'piezo-1', depthM: 10, measuredPressurePa: 90000 }],
      ),
    ).toThrow(RangeError);
  });

  it('emits hydrant q-dynamic, dp-static, q-flow and rejects non-finite inputs', () => {
    const nodes = generateHidranteTelemetryNodes(
      { id: 'net-1', networkPressurePa: 450000, nozzleDiameterM: 0.038, dischargeCoefficient: 0.95 },
      { id: 'target-1', reachHeightM: 15, jetAngleRad: Math.PI / 4 },
      { ambientPressurePa: 101325 },
    );
    expect(nodes.map((n) => n.type)).toEqual([
      'hydrant-q-dynamic',
      'hydrant-dp-static',
      'hydrant-q-flow',
    ]);
    expect(() =>
      generateHidranteTelemetryNodes(
        { id: 'net-1', networkPressurePa: Number.POSITIVE_INFINITY, nozzleDiameterM: 0.038, dischargeCoefficient: 0.95 },
        { id: 'target-1', reachHeightM: 15, jetAngleRad: Math.PI / 4 },
        { ambientPressurePa: 101325 },
      ),
    ).toThrow(RangeError);
  });

  it('emits misting q-dynamic, dp-static, q-flow and rejects non-finite inputs', () => {
    const nodes = generateMistingTelemetryNodes(
      { id: 'inj-1', inletAreaM2: 0.01, throatAreaM2: 0.002, deltaPPa: 2500 },
      { flowRateM3S: 0.001, pressurePa: 300000 },
      { availableFlowM3S: 0.05 },
    );
    expect(nodes.map((n) => n.type)).toEqual([
      'misting-q-dynamic',
      'misting-dp-static',
      'misting-q-flow',
    ]);
    expect(() =>
      generateMistingTelemetryNodes(
        { id: 'inj-1', inletAreaM2: 0.01, throatAreaM2: 0.002, deltaPPa: Number.NaN },
        { flowRateM3S: 0.001, pressurePa: 300000 },
        { availableFlowM3S: 0.05 },
      ),
    ).toThrow(RangeError);
  });

  it('emits slamflow telemetry only for validated real mesh artifacts (anti-placeholder)', () => {
    const empty = generateSlamFlowTelemetryNodes(
      { id: 'cam-1', keyframeCount: 45, coveragePercent: 80 },
      { id: 'proj-1' },
      { meshUri: '', meshFormat: 'glb', meshSizeBytes: 1024 },
    );
    expect(empty).toEqual([]);

    const nodes = generateSlamFlowTelemetryNodes(
      { id: 'cam-1', keyframeCount: 45, coveragePercent: 80 },
      { id: 'proj-1' },
      { meshUri: 'gs://praeventio/meshes/site-1.glb', meshFormat: 'glb', meshSizeBytes: 204800 },
      { inletVelocityMs: 1.2, outletVelocityMs: 2.4, crossSectionAreaM2: 4 },
    );
    expect(nodes.map((n) => n.type)).toEqual([
      'slamflow-q-dynamic',
      'slamflow-dp-static',
      'slamflow-q-flow',
    ]);
    expect(() =>
      generateSlamFlowTelemetryNodes(
        { id: 'cam-1', keyframeCount: Number.NaN },
        { id: 'proj-1' },
        { meshUri: 'gs://praeventio/meshes/site-1.glb', meshFormat: 'glb', meshSizeBytes: 204800 },
      ),
    ).toThrow(RangeError);
  });

  it('emits soilflow q-dynamic, dp-static, q-flow and rejects non-finite inputs', () => {
    const nodes = generateSlopeTelemetryNodes(
      { id: 'clay-1', dryReposeAngleRad: 0.61, saturationReductionRad: 0.15 },
      { id: 'slope-1', slopeAngleRad: 0.55, heightM: 12 },
      { waterTableDepthM: 4, waterDensityKgM3: 1000 },
    );
    expect(nodes.map((n) => n.type)).toEqual([
      'soilflow-q-dynamic',
      'soilflow-dp-static',
      'soilflow-q-flow',
    ]);
    expect(nodes[0].severity).toBe('high');
    expect(() =>
      generateSlopeTelemetryNodes(
        { id: 'clay-1', dryReposeAngleRad: 0.61, saturationReductionRad: 0.15 },
        { id: 'slope-1', slopeAngleRad: 0.55, heightM: Number.POSITIVE_INFINITY },
        { waterTableDepthM: 4, waterDensityKgM3: 1000 },
      ),
    ).toThrow(RangeError);
  });
});

// SPDX-License-Identifier: MIT
// OLA 1 · Z2 (Lote 1: ventilación y gases) — verifica emisión canónica de los
// 15 nodos físicos (-q-dynamic, -dp-static, -q-flow) y guardas finiteGuards.

import { describe, it, expect } from 'vitest';
import { generateConfinedSpaceTelemetryNodes } from './confinedSpaceHVAC';
import { generateGasDispersionTelemetryNodes } from './gasDispersionCloud';
import { generateGasLeakTelemetryNodes } from './gasLeakDetection';
import { generateHazmatPipeTelemetryNodes } from './hazmatPipePressure';
import { generateMiningVenturiTelemetryNodes } from './miningVenturi';

describe('Z2 Lote 1 — Bernoulli ventilación y gases (15 nodos canónicos)', () => {
  it('emite los 3 nodos físicos para confinedSpaceHVAC y rechaza NaN', () => {
    const nodes = generateConfinedSpaceTelemetryNodes(
      { id: 'esp-1', volumeM3: 100, contaminantRelDensity: 1.19 },
      { extractionVelocityMs: 6, intakeVelocityMs: 2, flowRateM3S: 0.25 },
      { measuredDeltaPPa: 20 },
    );
    expect(nodes.map((n) => n.type)).toEqual([
      'hvac-q-dynamic',
      'hvac-dp-static',
      'hvac-q-flow',
    ]);
    expect(() =>
      generateConfinedSpaceTelemetryNodes(
        { id: 'esp-1', volumeM3: Number.NaN, contaminantRelDensity: 1 },
        { extractionVelocityMs: 6, intakeVelocityMs: 2, flowRateM3S: 0.25 },
        { measuredDeltaPPa: 20 },
      ),
    ).toThrow(RangeError);
  });

  it('emite los 3 nodos físicos para gasDispersionCloud y rechaza Infinity', () => {
    const nodes = generateGasDispersionTelemetryNodes(
      { id: 'fuga-1', releaseRateKgS: 0.2, idlhMgM3: 100, relativeDensity: 1.2 },
      { windKmh: 18, pasquillStability: 'D' },
      { id: 'terreno-1', roughnessM: 0.1 },
    );
    expect(nodes.map((n) => n.type)).toEqual([
      'plumeflow-q-dynamic',
      'plumeflow-dp-static',
      'plumeflow-q-flow',
    ]);
    expect(() =>
      generateGasDispersionTelemetryNodes(
        { id: 'fuga-1', releaseRateKgS: Number.POSITIVE_INFINITY, idlhMgM3: 100, relativeDensity: 1.2 },
        { windKmh: 18, pasquillStability: 'D' },
        { id: 'terreno-1', roughnessM: 0.1 },
      ),
    ).toThrow(RangeError);
  });

  it('emite los 3 nodos físicos para gasLeakDetection', () => {
    const nodes = generateGasLeakTelemetryNodes(
      { id: 'pt-a', pressurePa: 200_000, velocityMs: 5, heightM: 0 },
      { id: 'pt-b', pressurePa: 180_000, velocityMs: 4.5, heightM: 0 },
      { id: 'glp', densityKgM3: 2.0, expectedFrictionLossJKg: 100, lelVolPercent: 1.8 },
    );
    expect(nodes.map((n) => n.type)).toEqual([
      'gasleak-q-dynamic',
      'gasleak-dp-static',
      'gasleak-q-flow',
    ]);
  });

  it('emite los 3 nodos físicos para hazmatPipePressure', () => {
    const nodes = generateHazmatPipeTelemetryNodes(
      { id: 'pipe-1', velocityInMs: 2, velocityOutMs: 6, heightDeltaM: 1 },
      { id: 'solvente', densityKgM3: 850, vaporPressurePa: 12_000 },
      { upstreamPressurePa: 150_000 },
    );
    expect(nodes.map((n) => n.type)).toEqual([
      'hazmatpipe-q-dynamic',
      'hazmatpipe-dp-static',
      'hazmatpipe-q-flow',
    ]);
  });

  it('emite los 3 nodos físicos para miningVenturi', () => {
    const nodes = generateMiningVenturiTelemetryNodes(
      { id: 'tunel-1', volumeM3: 500, inletAreaM2: 12, throatAreaM2: 4, deltaPPa: 80 },
      { sensorId: 'iot-co', measuredPpm: 15, oelPpm: 40 },
    );
    expect(nodes.map((n) => n.type)).toEqual([
      'mineventuri-q-dynamic',
      'mineventuri-dp-static',
      'mineventuri-q-flow',
    ]);
  });
});

// SPDX-License-Identifier: MIT
// B.8 — Cargas de viento en estructuras (wrap NCh 432).

import type { RiskNodePayload, RiskNodeSeverity } from '../types';
import {
  dynamicPressure,
  windLoadOnSurface,
  windSpeedKmhToMs,
} from '../../physics/bernoulliEngine';
import { assertFinite } from './finiteGuards.js';

const AIR_DENSITY_KG_M3 = 1.225;

export interface Structure {
  id: string;
  areaM2: number;
  /** Cp típico fachada barlovento NCh 432 = 0.8. */
  pressureCoefficient: number;
}

export interface StructWeather {
  windKmh: number;
}

export interface NChLimit {
  /** Fuerza máxima admisible declarada (N). */
  maxForceN: number;
}

/**
 * Genera nodo cuando `F = Cp·½ρv²·A` supera el límite NCh 432 declarado.
 */
export function generateStructuralWindNode(
  structure: Structure,
  weather: StructWeather,
  nchLimit: NChLimit,
): RiskNodePayload | null {
  // [Hy3-audit] Reject non-finite inputs BEFORE the legacy `<= 0` checks.
  // NaN slips past `<= 0` (IEEE 754), `+Infinity` slips past it too. A
  // node published with `forceN: NaN` is a fake prevention signal — worse
  // than no node because it teaches the supervisor to ignore alerts.
  assertFinite(structure.areaM2, 'structure.areaM2');
  assertFinite(structure.pressureCoefficient, 'structure.pressureCoefficient');
  assertFinite(weather.windKmh, 'weather.windKmh');
  assertFinite(nchLimit.maxForceN, 'nchLimit.maxForceN');
  if (structure.areaM2 <= 0 || nchLimit.maxForceN <= 0) return null;
  if (weather.windKmh <= 0) return null;

  const vMs = windSpeedKmhToMs(weather.windKmh);
  const forceN = windLoadOnSurface(
    structure.areaM2,
    vMs,
    structure.pressureCoefficient,
    AIR_DENSITY_KG_M3,
  );
  if (forceN <= nchLimit.maxForceN) return null;

  const ratio = forceN / nchLimit.maxForceN;
  const severity: RiskNodeSeverity = ratio > 1.5 ? 'critical' : 'high';

  return {
    title: 'Carga de viento NCh 432 superada en estructura',
    description: [
      `Estructura ${structure.id}: F=${(forceN / 1000).toFixed(2)} kN vs límite ${(nchLimit.maxForceN / 1000).toFixed(2)} kN (×${ratio.toFixed(2)}).`,
      `v=${weather.windKmh} km/h, A=${structure.areaM2} m², Cp=${structure.pressureCoefficient}.`,
      'Ref.: NCh 432 Of.71.',
    ].join('\n'),
    type: 'windload-alert',
    severity,
    metadata: {
      legacyGeneratorType: 'structural-wind',
      forceN, ratio, vMs,
    },
    connections: [structure.id],
    references: ['NCh 432 Of.71'],
  };
}

/**
 * Z2 — Emite los 3 nodos canónicos de telemetría Bernoulli para carga estructural
 * de viento (`windload-q-dynamic`, `windload-dp-static`, `windload-q-flow`).
 * Función pura con validación `assertFinite` (Audit-P07: sin persistencia automática).
 */
export function generateStructuralWindTelemetryNodes(
  structure: Structure,
  weather: StructWeather,
  nchLimit: NChLimit,
): RiskNodePayload[] {
  assertFinite(structure.areaM2, 'structure.areaM2');
  assertFinite(structure.pressureCoefficient, 'structure.pressureCoefficient');
  assertFinite(weather.windKmh, 'weather.windKmh');
  assertFinite(nchLimit.maxForceN, 'nchLimit.maxForceN');

  if (structure.areaM2 <= 0 || nchLimit.maxForceN <= 0) return [];
  if (weather.windKmh <= 0) return [];

  const vMs = windSpeedKmhToMs(weather.windKmh);
  const qDynamicPa = dynamicPressure(AIR_DENSITY_KG_M3, vMs);
  const dpStaticPa = qDynamicPa * structure.pressureCoefficient;
  const qFlowM3S = structure.areaM2 * vMs;
  const forceN = windLoadOnSurface(
    structure.areaM2,
    vMs,
    structure.pressureCoefficient,
    AIR_DENSITY_KG_M3,
  );
  const severity: RiskNodeSeverity = forceN > nchLimit.maxForceN ? 'high' : 'info';
  const refs = ['NCh 432 Of.71'];
  const connections = [structure.id];

  return [
    {
      title: 'Presión dinámica de viento NCh 432 sobre estructura',
      description: `Estructura ${structure.id}: q=${qDynamicPa.toFixed(1)} Pa (v=${weather.windKmh} km/h).`,
      type: 'windload-q-dynamic',
      severity,
      metadata: {
        qDynamicPa,
        vMs,
        airDensityKgM3: AIR_DENSITY_KG_M3,
      },
      connections,
      references: refs,
    },
    {
      title: 'Delta P estático sobre fachada estructural',
      description: `Estructura ${structure.id}: ΔP=${dpStaticPa.toFixed(1)} Pa (Cp=${structure.pressureCoefficient}).`,
      type: 'windload-dp-static',
      severity,
      metadata: {
        dpStaticPa,
        pressureCoefficient: structure.pressureCoefficient,
        forceN,
        maxForceN: nchLimit.maxForceN,
      },
      connections,
      references: refs,
    },
    {
      title: 'Caudal volumétrico de viento incidente en estructura',
      description: `Estructura ${structure.id}: Q=${qFlowM3S.toFixed(1)} m³/s (A=${structure.areaM2} m²).`,
      type: 'windload-q-flow',
      severity,
      metadata: {
        qFlowM3S,
        areaM2: structure.areaM2,
        vMs,
      },
      connections,
      references: refs,
    },
  ];
}

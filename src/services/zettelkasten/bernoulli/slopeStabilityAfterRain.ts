// SPDX-License-Identifier: MIT
// C.12 — Estabilidad de talud post-lluvia (ángulo de reposo + hidrostática).

import type { RiskNodePayload, RiskNodeSeverity } from '../types';
import { dynamicPressure } from '../../physics/bernoulliEngine';
import { assertFinite } from './finiteGuards.js';

const G_M_S2 = 9.80665;
const SEEPAGE_APERTURE_FACTOR_M = 1e-4;

export interface SlopeMaterial {
  id: string;
  /** Ángulo de reposo seco (rad). Arena: ~0.61; grava: ~0.64. Eurocódigo 7. */
  dryReposeAngleRad: number;
  /** Reducción del ángulo por saturación (rad). */
  saturationReductionRad: number;
}

export interface SlopeGeometry {
  id: string;
  /** Ángulo del talud (rad). */
  slopeAngleRad: number;
  /** Altura del talud (m). */
  heightM: number;
}

export interface HydrostaticContext {
  /** Profundidad de la napa freática desde la superficie (m). */
  waterTableDepthM: number;
  /** Densidad del agua (kg/m³). */
  waterDensityKgM3: number;
}

/**
 * Genera nodo si el ángulo del talud excede el ángulo de reposo saturado
 * o si la presión hidrostática a profundidad de napa supera 50 kPa
 * (umbral conservador para suelos cohesivos). Ref.: DS 132 Art. 32, Eurocódigo 7.
 */
export function generateSlopeStabilityNode(
  material: SlopeMaterial,
  slope: SlopeGeometry,
  hydrostatic: HydrostaticContext,
): RiskNodePayload | null {
  if (slope.heightM <= 0) return null;
  if (hydrostatic.waterDensityKgM3 <= 0) return null;

  const saturatedReposeRad = material.dryReposeAngleRad - material.saturationReductionRad;
  const slopeOverRepose = slope.slopeAngleRad > saturatedReposeRad;
  const submergedDepth = Math.max(slope.heightM - hydrostatic.waterTableDepthM, 0);
  const hydrostaticPa = hydrostatic.waterDensityKgM3 * G_M_S2 * submergedDepth;
  const hydrostaticHigh = hydrostaticPa > 50000;

  if (!slopeOverRepose && !hydrostaticHigh) return null;

  const severity: RiskNodeSeverity = slopeOverRepose && hydrostaticHigh ? 'critical' : 'high';

  return {
    title: 'Talud inestable post-lluvia: ángulo o presión hidrostática críticos',
    description: [
      `Material ${material.id} en talud ${slope.id} (h=${slope.heightM} m).`,
      `Ángulo talud=${(slope.slopeAngleRad * 180 / Math.PI).toFixed(1)}° vs reposo saturado=${(saturatedReposeRad * 180 / Math.PI).toFixed(1)}°.`,
      `Presión hidrostática (z=${submergedDepth.toFixed(1)} m): ${(hydrostaticPa / 1000).toFixed(1)} kPa.`,
      'Ref.: DS 132 Art. 32, Eurocódigo 7.',
    ].join('\n'),
    type: 'soilflow-alert',
    severity,
    metadata: {
      legacyGeneratorType: 'slope-stability',
      saturatedReposeRad,
      slopeOverRepose,
      hydrostaticPa,
      hydrostaticHigh,
      submergedDepthM: submergedDepth,
    },
    connections: [material.id, slope.id],
    references: ['DS 132 Art. 32', 'Eurocódigo 7'],
  };
}

/**
 * PR F8-2 (Ola 4) — Emite el nodo geotécnico canónico `slope-instability`
 * cuando `generateSlopeStabilityNode` detecta inestabilidad post-lluvia.
 */
export function generateSlopeInstabilityNode(
  material: SlopeMaterial,
  slope: SlopeGeometry,
  hydrostatic: HydrostaticContext,
): RiskNodePayload | null {
  const base = generateSlopeStabilityNode(material, slope, hydrostatic);
  if (!base) return null;
  return {
    ...base,
    type: 'slope-instability',
    title: 'Inestabilidad de talud detectada post-lluvia',
  };
}

/**
 * Z2 — Emite los 3 nodos canónicos de telemetría Bernoulli para flujo en suelos
 * (`soilflow-q-dynamic`, `soilflow-dp-static`, `soilflow-q-flow`). Función pura
 * con validación `assertFinite` (Audit-P07: sin persistencia automática).
 */
export function generateSlopeTelemetryNodes(
  material: SlopeMaterial,
  slope: SlopeGeometry,
  hydrostatic: HydrostaticContext,
): RiskNodePayload[] {
  assertFinite(material.dryReposeAngleRad, 'material.dryReposeAngleRad');
  assertFinite(material.saturationReductionRad, 'material.saturationReductionRad');
  assertFinite(slope.slopeAngleRad, 'slope.slopeAngleRad');
  assertFinite(slope.heightM, 'slope.heightM');
  assertFinite(hydrostatic.waterTableDepthM, 'hydrostatic.waterTableDepthM');
  assertFinite(hydrostatic.waterDensityKgM3, 'hydrostatic.waterDensityKgM3');

  if (slope.heightM <= 0 || hydrostatic.waterDensityKgM3 <= 0) return [];

  const submergedDepthM = Math.max(slope.heightM - hydrostatic.waterTableDepthM, 0);
  const dpStaticPa = hydrostatic.waterDensityKgM3 * G_M_S2 * submergedDepthM;
  const seepageVelocityMs = Math.sqrt((2 * dpStaticPa) / hydrostatic.waterDensityKgM3);
  const qDynamicPa = dynamicPressure(hydrostatic.waterDensityKgM3, seepageVelocityMs);
  const qFlowM3S = seepageVelocityMs * submergedDepthM * SEEPAGE_APERTURE_FACTOR_M;
  const severity: RiskNodeSeverity = dpStaticPa > 50000 ? 'high' : 'info';
  const refs = ['DS 132 Art. 32', 'Eurocódigo 7'];
  const connections = [material.id, slope.id];

  return [
    {
      title: 'Presión dinámica de infiltración en talud',
      description: `Talud ${slope.id} (${material.id}): q=${(qDynamicPa / 1000).toFixed(1)} kPa (v=${seepageVelocityMs.toFixed(2)} m/s).`,
      type: 'soilflow-q-dynamic',
      severity,
      metadata: {
        qDynamicPa,
        seepageVelocityMs,
        waterDensityKgM3: hydrostatic.waterDensityKgM3,
      },
      connections,
      references: refs,
    },
    {
      title: 'Delta P estático hidrostático en talud',
      description: `Talud ${slope.id} (${material.id}): ΔP=${(dpStaticPa / 1000).toFixed(1)} kPa (z=${submergedDepthM.toFixed(1)} m).`,
      type: 'soilflow-dp-static',
      severity,
      metadata: {
        dpStaticPa,
        submergedDepthM,
      },
      connections,
      references: refs,
    },
    {
      title: 'Caudal estimado de escorrentía/infiltración en talud',
      description: `Talud ${slope.id} (${material.id}): Q=${(qFlowM3S * 1000).toFixed(3)} L/s.`,
      type: 'soilflow-q-flow',
      severity,
      metadata: {
        qFlowM3S,
        submergedDepthM,
        seepageVelocityMs,
      },
      connections,
      references: refs,
    },
  ];
}

// SPDX-License-Identifier: MIT
// A.4 — Monitoreo de espacios confinados: gradiente de presión HVAC.

import type { RiskNodePayload, RiskNodeSeverity } from '../types';
import { dynamicPressure, staticPressureDelta } from '../../physics/bernoulliEngine';
import { assertFinite } from './finiteGuards';

const AIR_DENSITY_KG_M3 = 1.225; // NIST air

export interface ConfinedSpace {
  id: string;
  volumeM3: number;
  /** Densidad relativa del contaminante (1.0 = aire). H2S = 1.19. */
  contaminantRelDensity: number;
}

export interface ConfinedExtractor {
  /** Velocidad de extracción inferior (m/s). */
  extractionVelocityMs: number;
  /** Velocidad de aspiración superior (m/s). */
  intakeVelocityMs: number;
  /** Caudal nominal (m³/s). */
  flowRateM3S: number;
}

export interface ContaminantSensor {
  /** Gradiente de presión medido por el sensor (Pa). */
  measuredDeltaPPa: number;
}

/** Tolerancia normativa: ±20 % del gradiente calculado (DS 594 Art. 35). */
const TOLERANCE = 0.2;
/** Renovaciones de aire / hora mínimas. */
const MIN_ACH = 6;

/**
 * Genera un nodo Zettelkasten si el gradiente de presión necesario para evacuar
 * gases pesados (H₂S, CO₂) NO se cumple según `ΔP = ½ρ(v₂²−v₁²)`, o si el
 * sensor mide >20 % de desviación del cálculo, o si ACH < 6. Ref.: DS 594
 * Art. 35 / Art. 61, DS 132 Art. 74, OSHA 29 CFR 1910.146.
 */
export function generateConfinedSpaceVentNode(
  space: ConfinedSpace,
  extractor: ConfinedExtractor,
  contaminant: ContaminantSensor,
): RiskNodePayload | null {
  if (space.volumeM3 <= 0 || extractor.flowRateM3S <= 0) return null;

  const rhoEffective = AIR_DENSITY_KG_M3 * Math.max(space.contaminantRelDensity, 0.5);
  const computedDelta = staticPressureDelta(
    rhoEffective,
    extractor.intakeVelocityMs,
    extractor.extractionVelocityMs,
  );
  const ach = (extractor.flowRateM3S * 3600) / space.volumeM3;
  const deviation = computedDelta !== 0
    ? Math.abs((contaminant.measuredDeltaPPa - computedDelta) / computedDelta)
    : 0;
  const achOk = ach >= MIN_ACH;
  const gradientOk = computedDelta > 0;
  const sensorOk = deviation <= TOLERANCE;

  if (achOk && gradientOk && sensorOk) return null;

  const severity: RiskNodeSeverity = !gradientOk || !achOk ? 'critical' : 'high';

  return {
    title: 'Gradiente de presión insuficiente para espacio confinado',
    description: [
      `Espacio ${space.id} (V=${space.volumeM3} m³, ρ_rel=${space.contaminantRelDensity}).`,
      `ΔP calculado: ${computedDelta.toFixed(1)} Pa, sensor: ${contaminant.measuredDeltaPPa.toFixed(1)} Pa, desviación ${(deviation * 100).toFixed(0)}%.`,
      `ACH=${ach.toFixed(1)} (mín ${MIN_ACH}).`,
      'Ref.: DS 594 Art. 35 / 61, DS 132 Art. 74, OSHA 29 CFR 1910.146.',
    ].join('\n'),
    type: 'hvac-alert',
    severity,
    metadata: {
      legacyGeneratorType: 'confined-space-vent',
      computedDeltaPa: computedDelta,
      measuredDeltaPa: contaminant.measuredDeltaPPa,
      deviation,
      ach,
      achOk,
      gradientOk,
      sensorOk,
    },
    connections: [space.id],
    references: ['DS 594 Art. 35', 'DS 594 Art. 61', 'DS 132 Art. 74', 'OSHA 29 CFR 1910.146'],
  };
}

/**
 * Z2 — Emite los 3 nodos canónicos de telemetría física para ventilación de
 * espacio confinado (`hvac-q-dynamic`, `hvac-dp-static`, `hvac-q-flow`).
 * Puro y validado con `finiteGuards` (sin auto-persistencia, Audit-P07).
 */
export function generateConfinedSpaceTelemetryNodes(
  space: ConfinedSpace,
  extractor: ConfinedExtractor,
  contaminant: ContaminantSensor,
): RiskNodePayload[] {
  assertFinite(space.volumeM3, 'space.volumeM3');
  assertFinite(space.contaminantRelDensity, 'space.contaminantRelDensity');
  assertFinite(extractor.extractionVelocityMs, 'extractor.extractionVelocityMs');
  assertFinite(extractor.intakeVelocityMs, 'extractor.intakeVelocityMs');
  assertFinite(extractor.flowRateM3S, 'extractor.flowRateM3S');
  assertFinite(contaminant.measuredDeltaPPa, 'contaminant.measuredDeltaPPa');
  if (space.volumeM3 <= 0 || extractor.flowRateM3S <= 0) return [];

  const rhoEffective = AIR_DENSITY_KG_M3 * Math.max(space.contaminantRelDensity, 0.5);
  const qDynamicPa = dynamicPressure(rhoEffective, extractor.extractionVelocityMs);
  const dpStaticPa = staticPressureDelta(
    rhoEffective,
    extractor.intakeVelocityMs,
    extractor.extractionVelocityMs,
  );
  const ach = (extractor.flowRateM3S * 3600) / space.volumeM3;
  const refs = ['DS 594 Art. 35', 'DS 594 Art. 61', 'DS 132 Art. 74', 'OSHA 29 CFR 1910.146'];

  return [
    {
      title: 'Presión dinámica de extracción HVAC',
      description: `Espacio ${space.id}: q = ${qDynamicPa.toFixed(1)} Pa (v=${extractor.extractionVelocityMs.toFixed(2)} m/s).`,
      type: 'hvac-q-dynamic',
      severity: 'low',
      metadata: { spaceId: space.id, qDynamicPa, rhoEffective, extractionVelocityMs: extractor.extractionVelocityMs },
      connections: [space.id],
      references: refs,
    },
    {
      title: 'Gradiente estático ΔP en espacio confinado',
      description: `Espacio ${space.id}: ΔP = ${dpStaticPa.toFixed(1)} Pa (sensor ${contaminant.measuredDeltaPPa.toFixed(1)} Pa).`,
      type: 'hvac-dp-static',
      severity: dpStaticPa <= 0 ? 'high' : 'low',
      metadata: { spaceId: space.id, dpStaticPa, measuredDeltaPPa: contaminant.measuredDeltaPPa },
      connections: [space.id],
      references: refs,
    },
    {
      title: 'Caudal volumétrico de renovación HVAC',
      description: `Espacio ${space.id}: Q = ${extractor.flowRateM3S.toFixed(3)} m³/s (ACH=${ach.toFixed(1)}).`,
      type: 'hvac-q-flow',
      severity: ach < MIN_ACH ? 'high' : 'low',
      metadata: { spaceId: space.id, flowRateM3S: extractor.flowRateM3S, ach },
      connections: [space.id],
      references: refs,
    },
  ];
}

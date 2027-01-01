// SPDX-License-Identifier: MIT
// B.9 — Fatiga del respirador (NIOSH 42 CFR Part 84).

import type { RiskNodePayload, RiskNodeSeverity } from '../types';
import { dynamicPressure, respiratorPressureDrop } from '../../physics/bernoulliEngine';
import { assertFinite } from './finiteGuards.js';

const AIR_DENSITY_KG_M3 = 1.225;
const TRACHEA_AREA_M2 = 2.5e-4;

export interface WorkerInfo {
  id: string;
  /** Caudal respiratorio (m³/s). NIOSH ref reposo ≈ 1e-3 m³/s. */
  breathingFlowM3S: number;
}

export interface RespiratorMask {
  id: string;
  /** Resistencia filtro (Pa·s/m³). N95 ≈ 800. */
  filterResistancePaSPerM3: number;
  /** Caída de presión nominal admisible (Pa). NIOSH N95 ≤ 343 Pa @ 85 L/min. */
  maxPressureDropPa: number;
}

export interface AmbientCondition {
  /** Temperatura ambiente (°C). */
  temperatureC: number;
}

/**
 * Genera nodo cuando `Δp = R·Q` supera el límite NIOSH del respirador.
 * Ref.: NIOSH 42 CFR Part 84, DS 594 Art. 53.
 */
export function generateRespiratorFatigueNode(
  worker: WorkerInfo,
  mask: RespiratorMask,
  ambient: AmbientCondition,
): RiskNodePayload | null {
  if (worker.breathingFlowM3S <= 0) return null;
  if (mask.filterResistancePaSPerM3 <= 0) return null;

  const dropPa = respiratorPressureDrop(mask.filterResistancePaSPerM3, worker.breathingFlowM3S);
  // Corrección por calor (>30 °C aumenta caudal +20 %).
  const adjustedDrop = ambient.temperatureC > 30 ? dropPa * 1.2 : dropPa;
  if (adjustedDrop <= mask.maxPressureDropPa) return null;

  const ratio = adjustedDrop / mask.maxPressureDropPa;
  const severity: RiskNodeSeverity = ratio > 1.5 ? 'high' : 'medium';

  return {
    title: 'Fatiga respiratoria: caída de presión sobre límite NIOSH',
    description: [
      `Trabajador ${worker.id} con respirador ${mask.id}: Δp=${adjustedDrop.toFixed(1)} Pa (límite ${mask.maxPressureDropPa.toFixed(0)} Pa).`,
      `Ratio: ${ratio.toFixed(2)} — relevar antes del fin de turno.`,
      'Ref.: NIOSH 42 CFR Part 84, DS 594 Art. 53.',
    ].join('\n'),
    type: 'respirator-alert',
    severity,
    metadata: {
      legacyGeneratorType: 'respirator-fatigue',
      dropPa, adjustedDrop, ratio, temperatureC: ambient.temperatureC,
    },
    connections: [worker.id, mask.id],
    references: ['NIOSH 42 CFR Part 84', 'DS 594 Art. 53'],
  };
}

/**
 * Generates canonical `fatigue-alert` when sustained respirator pressure drop
 * reaches >= 1.5x the NIOSH limit (PR F9-5, zero worker PII).
 */
export function generateFatigueAlertNode(
  worker: WorkerInfo,
  mask: RespiratorMask,
  ambient: AmbientCondition,
): RiskNodePayload | null {
  if (worker.breathingFlowM3S <= 0) return null;
  if (mask.filterResistancePaSPerM3 <= 0) return null;
  if (mask.maxPressureDropPa <= 0) return null;

  const dropPa = respiratorPressureDrop(mask.filterResistancePaSPerM3, worker.breathingFlowM3S);
  const adjustedDrop = ambient.temperatureC > 30 ? dropPa * 1.2 : dropPa;
  const ratio = adjustedDrop / mask.maxPressureDropPa;
  if (ratio < 1.5) return null;

  const severity: RiskNodeSeverity = ratio >= 2.0 ? 'critical' : 'high';

  return {
    title: 'Alerta de fatiga por esfuerzo respiratorio sostenido',
    description: [
      `Δp ajustada=${adjustedDrop.toFixed(1)} Pa sobre límite ${mask.maxPressureDropPa.toFixed(0)} Pa (ratio ${ratio.toFixed(2)}).`,
      'Se recomienda relevo inmediato e inspección de filtro.',
      'Ref.: SUSESO, NIOSH 42 CFR Part 84, DS 594 Art. 53.',
    ].join('\n'),
    type: 'fatigue-alert',
    severity,
    metadata: {
      dropPa,
      adjustedDrop,
      ratio,
      temperatureC: ambient.temperatureC,
    },
    connections: [mask.id],
    references: ['SUSESO', 'NIOSH 42 CFR Part 84', 'DS 594 Art. 53'],
  };
}

/**
 * Z2 — Emite los 3 nodos canónicos de telemetría Bernoulli para respirador
 * (`respirator-q-dynamic`, `respirator-dp-static`, `respirator-q-flow`).
 * Función pura con validación `assertFinite` (Audit-P07: sin persistencia automática).
 */
export function generateRespiratorTelemetryNodes(
  worker: WorkerInfo,
  mask: RespiratorMask,
  ambient: AmbientCondition,
): RiskNodePayload[] {
  assertFinite(worker.breathingFlowM3S, 'worker.breathingFlowM3S');
  assertFinite(mask.filterResistancePaSPerM3, 'mask.filterResistancePaSPerM3');
  assertFinite(mask.maxPressureDropPa, 'mask.maxPressureDropPa');
  assertFinite(ambient.temperatureC, 'ambient.temperatureC');

  if (worker.breathingFlowM3S <= 0 || mask.filterResistancePaSPerM3 <= 0) return [];

  const dropPa = respiratorPressureDrop(mask.filterResistancePaSPerM3, worker.breathingFlowM3S);
  const dpStaticPa = ambient.temperatureC > 30 ? dropPa * 1.2 : dropPa;
  const airwayVelocityMs = worker.breathingFlowM3S / TRACHEA_AREA_M2;
  const qDynamicPa = dynamicPressure(AIR_DENSITY_KG_M3, airwayVelocityMs);
  const qFlowM3S = worker.breathingFlowM3S;
  const severity: RiskNodeSeverity = dpStaticPa > mask.maxPressureDropPa ? 'high' : 'info';
  const refs = ['NIOSH 42 CFR Part 84', 'DS 594 Art. 53'];
  const connections = [worker.id, mask.id];

  return [
    {
      title: 'Presión dinámica de flujo en respirador',
      description: `Respirador ${mask.id} (${worker.id}): q=${qDynamicPa.toFixed(2)} Pa (v=${airwayVelocityMs.toFixed(2)} m/s).`,
      type: 'respirator-q-dynamic',
      severity,
      metadata: {
        qDynamicPa,
        airwayVelocityMs,
        airDensityKgM3: AIR_DENSITY_KG_M3,
      },
      connections,
      references: refs,
    },
    {
      title: 'Delta P estático en filtro de respirador',
      description: `Respirador ${mask.id} (${worker.id}): ΔP=${dpStaticPa.toFixed(1)} Pa (límite ${mask.maxPressureDropPa.toFixed(0)} Pa).`,
      type: 'respirator-dp-static',
      severity,
      metadata: {
        dpStaticPa,
        rawDropPa: dropPa,
        temperatureC: ambient.temperatureC,
        maxPressureDropPa: mask.maxPressureDropPa,
      },
      connections,
      references: refs,
    },
    {
      title: 'Caudal respiratorio a través de máscara',
      description: `Respirador ${mask.id} (${worker.id}): Q=${(qFlowM3S * 60000).toFixed(1)} L/min.`,
      type: 'respirator-q-flow',
      severity,
      metadata: {
        qFlowM3S,
        flowLMin: qFlowM3S * 60000,
      },
      connections,
      references: refs,
    },
  ];
}

// SPDX-License-Identifier: MIT
// B.10 — Capacidad pulmonar + altitud (DS 594 Art. 49 / DS 28/2012).

import type { RiskNodePayload, RiskNodeSeverity } from '../types';
import { dynamicPressure, respiratorPressureDrop } from '../../physics/bernoulliEngine';
import { assertFinite } from './finiteGuards.js';

/** Constante barométrica (Pa) NIST sea-level. */
const P0_PA = 101325;
/** Tasa de lapso atmosférico (K/m). */
const LAPSE_K_M = 0.0065;
const T0_K = 288.15;
const G_M_S2 = 9.80665;
const M_AIR_KG_MOL = 0.0289644;
const R_J_MOLK = 8.31446;
/** Umbral DS 594 Art. 49: trabajos en altitud ≥ 3000 msnm. */
const ALT_THRESHOLD_M = 3000;
const SEA_LEVEL_AIR_DENSITY_KG_M3 = 1.225;
const TRACHEA_AREA_M2 = 2.5e-4;

export interface PulmonaryWorker {
  id: string;
  /** Peak Expiratory Flow (L/min). */
  pefLMin: number;
}

export interface AltitudeContext {
  /** Altitud en m s.n.m. */
  masl: number;
}

export interface PulmonaryMask {
  id: string;
  filterResistancePaSPerM3: number;
  /** Caída crítica que dispara descanso obligatorio (Pa). */
  criticalDropPa: number;
}

/**
 * Modelo barométrico NIST: `P(h) = P0·(1 − Lh/T0)^(gM/RL)`.
 * Genera nodo si la combinación PEF + altitud + máscara excede el umbral
 * crítico. Ref.: DS 594 Art. 49, DS 28/2012, NIOSH (informacional).
 */
export function generatePulmonaryNode(
  worker: PulmonaryWorker,
  altitude: AltitudeContext,
  mask: PulmonaryMask,
): RiskNodePayload | null {
  if (worker.pefLMin <= 0) return null;

  const flowM3S = worker.pefLMin / 60000;
  const exponent = (G_M_S2 * M_AIR_KG_MOL) / (R_J_MOLK * LAPSE_K_M);
  const pH = P0_PA * Math.pow(Math.max(1 - (LAPSE_K_M * altitude.masl) / T0_K, 0.01), exponent);
  const pressureRatio = pH / P0_PA;
  // Aire enrarecido: el trabajador respira más rápido para mantener O₂ → flujo escala como 1/ratio.
  const altitudeMultiplier = altitude.masl > ALT_THRESHOLD_M ? 1 / pressureRatio : 1;
  const adjustedDrop = respiratorPressureDrop(mask.filterResistancePaSPerM3, flowM3S) * altitudeMultiplier;

  if (adjustedDrop <= mask.criticalDropPa) return null;

  const severity: RiskNodeSeverity = altitude.masl > ALT_THRESHOLD_M ? 'high' : 'medium';

  return {
    title: 'Capacidad pulmonar comprometida en altitud',
    description: [
      `Trabajador ${worker.id} (PEF=${worker.pefLMin} L/min) con máscara ${mask.id} a ${altitude.masl} m s.n.m.`,
      `P(h)=${(pH / 1000).toFixed(1)} kPa; multiplicador altitud×${altitudeMultiplier.toFixed(2)}.`,
      `Δp ajustado=${adjustedDrop.toFixed(2)} Pa vs crítico ${mask.criticalDropPa.toFixed(2)} Pa.`,
      'Ref.: DS 594 Art. 49, DS 28/2012.',
    ].join('\n'),
    type: 'altitude-resp-alert',
    severity,
    metadata: {
      legacyGeneratorType: 'pulmonary-altitude',
      flowM3S,
      ambientPressurePa: pH,
      altitudeMultiplier,
      adjustedDrop,
    },
    connections: [worker.id, mask.id],
    references: ['DS 594 Art. 49', 'DS 28/2012'],
  };
}

/**
 * PR F8-2 (Ola 4) — Emite el nodo climático canónico `altitude-hypoxia-risk`
 * cuando la faena supera los 3.000 m s.n.m. (DS 594 Art. 49 / DS 28/2012).
 */
export function generateAltitudeHypoxiaNode(
  worker: PulmonaryWorker,
  altitude: AltitudeContext,
): RiskNodePayload | null {
  if (worker.pefLMin <= 0 || altitude.masl < ALT_THRESHOLD_M) return null;
  const severity: RiskNodeSeverity = altitude.masl >= 4000 ? 'critical' : 'high';
  return {
    title: 'Riesgo de hipoxia por altura geográfica',
    description: [
      `Trabajador ${worker.id} operando a ${altitude.masl} m s.n.m. (≥ ${ALT_THRESHOLD_M} m).`,
      'Ref.: DS 594 Art. 49, DS 28/2012.',
    ].join('\n'),
    type: 'altitude-hypoxia-risk',
    severity,
    metadata: {
      masl: altitude.masl,
      pefLMin: worker.pefLMin,
    },
    connections: [worker.id],
    references: ['DS 594 Art. 49', 'DS 28/2012'],
  };
}

/**
 * Z2 — Emite los 3 nodos canónicos de telemetría Bernoulli para respiración en altitud
 * (`altitude-resp-q-dynamic`, `altitude-resp-dp-static`, `altitude-resp-q-flow`).
 * Función pura con validación `assertFinite` (Audit-P07: sin persistencia automática).
 */
export function generatePulmonaryTelemetryNodes(
  worker: PulmonaryWorker,
  altitude: AltitudeContext,
  mask: PulmonaryMask,
): RiskNodePayload[] {
  assertFinite(worker.pefLMin, 'worker.pefLMin');
  assertFinite(altitude.masl, 'altitude.masl');
  assertFinite(mask.filterResistancePaSPerM3, 'mask.filterResistancePaSPerM3');
  assertFinite(mask.criticalDropPa, 'mask.criticalDropPa');

  if (worker.pefLMin <= 0 || mask.filterResistancePaSPerM3 < 0) return [];

  const qFlowM3S = worker.pefLMin / 60000;
  const exponent = (G_M_S2 * M_AIR_KG_MOL) / (R_J_MOLK * LAPSE_K_M);
  const pH = P0_PA * Math.pow(Math.max(1 - (LAPSE_K_M * altitude.masl) / T0_K, 0.01), exponent);
  const pressureRatio = pH / P0_PA;
  const airDensityKgM3 = SEA_LEVEL_AIR_DENSITY_KG_M3 * pressureRatio;
  const altitudeMultiplier = altitude.masl > ALT_THRESHOLD_M ? 1 / pressureRatio : 1;
  const dpStaticPa = respiratorPressureDrop(mask.filterResistancePaSPerM3, qFlowM3S) * altitudeMultiplier;
  const airwayVelocityMs = qFlowM3S / TRACHEA_AREA_M2;
  const qDynamicPa = dynamicPressure(airDensityKgM3, airwayVelocityMs);
  const severity: RiskNodeSeverity = dpStaticPa > mask.criticalDropPa ? 'high' : 'info';
  const refs = ['DS 594 Art. 49', 'DS 28/2012'];
  const connections = [worker.id, mask.id];

  return [
    {
      title: 'Presión dinámica de flujo espiratorio en altitud',
      description: `Trabajador ${worker.id} a ${altitude.masl} m s.n.m.: q=${qDynamicPa.toFixed(2)} Pa (ρ=${airDensityKgM3.toFixed(3)} kg/m³).`,
      type: 'altitude-resp-q-dynamic',
      severity,
      metadata: {
        qDynamicPa,
        airwayVelocityMs,
        airDensityKgM3,
        masl: altitude.masl,
      },
      connections,
      references: refs,
    },
    {
      title: 'Delta P estático en máscara respiratoria en altitud',
      description: `Trabajador ${worker.id} (${mask.id}) a ${altitude.masl} m s.n.m.: ΔP=${dpStaticPa.toFixed(2)} Pa.`,
      type: 'altitude-resp-dp-static',
      severity,
      metadata: {
        dpStaticPa,
        ambientPressurePa: pH,
        altitudeMultiplier,
        criticalDropPa: mask.criticalDropPa,
      },
      connections,
      references: refs,
    },
    {
      title: 'Caudal espiratorio pico (PEF) en altitud',
      description: `Trabajador ${worker.id}: Q=${worker.pefLMin.toFixed(0)} L/min (${qFlowM3S.toExponential(2)} m³/s).`,
      type: 'altitude-resp-q-flow',
      severity,
      metadata: {
        qFlowM3S,
        pefLMin: worker.pefLMin,
        masl: altitude.masl,
      },
      connections,
      references: refs,
    },
  ];
}

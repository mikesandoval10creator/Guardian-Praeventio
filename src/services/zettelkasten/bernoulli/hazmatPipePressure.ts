// SPDX-License-Identifier: MIT
// B.7 — Presión en tuberías hazmat + cavitación check.

import type { RiskNodePayload, RiskNodeSeverity } from '../types';
import { dynamicPressure, staticPressureDelta } from '../../physics/bernoulliEngine';
import { assertFinite } from './finiteGuards';

const G_M_S2 = 9.80665;

export interface HazmatPipeSegment {
  id: string;
  /** Velocidad upstream (m/s). */
  velocityInMs: number;
  /** Velocidad downstream / garganta (m/s). */
  velocityOutMs: number;
  /** Diferencia cota (m). */
  heightDeltaM: number;
}

export interface HazmatFluid {
  id: string;
  /** Densidad (kg/m³). */
  densityKgM3: number;
  /** Presión de vapor a temperatura de operación (Pa). NIST. */
  vaporPressurePa: number;
}

export interface PumpHead {
  /** Presión a la salida de la bomba (Pa). */
  upstreamPressurePa: number;
}

/**
 * Calcula presión downstream con `P₂ = P₁ + ½ρ(v₁²−v₂²) − ρg·Δh` y verifica
 * cavitación (P₂ ≤ vapor pressure). Ref.: DS 43/2015, NFPA 30.
 */
export function generateHazmatPipeNode(
  pipe: HazmatPipeSegment,
  fluid: HazmatFluid,
  pumpHead: PumpHead,
): RiskNodePayload | null {
  if (fluid.densityKgM3 <= 0) return null;

  const dynamicTerm = staticPressureDelta(fluid.densityKgM3, pipe.velocityOutMs, pipe.velocityInMs);
  const hydrostatic = fluid.densityKgM3 * G_M_S2 * pipe.heightDeltaM;
  const downstreamPa = pumpHead.upstreamPressurePa + dynamicTerm - hydrostatic;
  const cavitates = downstreamPa <= fluid.vaporPressurePa;

  if (!cavitates && downstreamPa > 0) return null;

  const severity: RiskNodeSeverity = cavitates ? 'critical' : 'high';

  return {
    title: 'Riesgo de cavitación o presión negativa en tubería hazmat',
    description: [
      `Tramo ${pipe.id} (${fluid.id}).`,
      `P_downstream=${(downstreamPa / 1000).toFixed(1)} kPa vs P_vapor=${(fluid.vaporPressurePa / 1000).toFixed(1)} kPa.`,
      cavitates ? 'CAVITACIÓN: detener bomba y revisar NPSH.' : 'Presión negativa: ingreso de aire posible.',
      'Ref.: DS 43/2015, NFPA 30.',
    ].join('\n'),
    type: 'hazmatpipe-alert',
    severity,
    metadata: {
      legacyGeneratorType: 'hazmat-pipe',
      downstreamPa,
      dynamicTermPa: dynamicTerm,
      hydrostaticPa: hydrostatic,
      cavitates,
    },
    connections: [pipe.id, fluid.id],
    references: ['DS 43/2015', 'NFPA 30'],
  };
}

/**
 * Z2 — Emite los 3 nodos canónicos de telemetría física en tubería hazmat
 * (`hazmatpipe-q-dynamic`, `hazmatpipe-dp-static`, `hazmatpipe-q-flow`).
 * Puro y validado con `finiteGuards` (sin auto-persistencia, Audit-P07).
 */
export function generateHazmatPipeTelemetryNodes(
  pipe: HazmatPipeSegment,
  fluid: HazmatFluid,
  pumpHead: PumpHead,
  pipeAreaM2 = 0.01,
): RiskNodePayload[] {
  assertFinite(pipe.velocityInMs, 'pipe.velocityInMs');
  assertFinite(pipe.velocityOutMs, 'pipe.velocityOutMs');
  assertFinite(pipe.heightDeltaM, 'pipe.heightDeltaM');
  assertFinite(fluid.densityKgM3, 'fluid.densityKgM3');
  assertFinite(fluid.vaporPressurePa, 'fluid.vaporPressurePa');
  assertFinite(pumpHead.upstreamPressurePa, 'pumpHead.upstreamPressurePa');
  assertFinite(pipeAreaM2, 'pipeAreaM2');
  if (fluid.densityKgM3 <= 0 || pipeAreaM2 <= 0) return [];

  const qDynamicPa = dynamicPressure(fluid.densityKgM3, pipe.velocityOutMs);
  const dpStaticPa = staticPressureDelta(fluid.densityKgM3, pipe.velocityOutMs, pipe.velocityInMs);
  const flowM3S = Math.abs(pipe.velocityInMs) * pipeAreaM2;
  const refs = ['DS 43/2015', 'NFPA 30'];
  const conns = [pipe.id, fluid.id];

  return [
    {
      title: 'Presión dinámica en tubería hazmat',
      description: `Tramo ${pipe.id} (${fluid.id}): q = ${qDynamicPa.toFixed(1)} Pa (v_out=${pipe.velocityOutMs.toFixed(2)} m/s).`,
      type: 'hazmatpipe-q-dynamic',
      severity: 'low',
      metadata: { qDynamicPa, velocityOutMs: pipe.velocityOutMs, densityKgM3: fluid.densityKgM3 },
      connections: conns,
      references: refs,
    },
    {
      title: 'Diferencial estático ΔP en tubería hazmat',
      description: `Tramo ${pipe.id} (${fluid.id}): ΔP = ${dpStaticPa.toFixed(1)} Pa (P_up=${(pumpHead.upstreamPressurePa / 1000).toFixed(1)} kPa).`,
      type: 'hazmatpipe-dp-static',
      severity: 'low',
      metadata: { dpStaticPa, upstreamPressurePa: pumpHead.upstreamPressurePa, vaporPressurePa: fluid.vaporPressurePa },
      connections: conns,
      references: refs,
    },
    {
      title: 'Caudal volumétrico en tubería hazmat',
      description: `Tramo ${pipe.id} (${fluid.id}): Q = ${flowM3S.toFixed(4)} m³/s (A=${pipeAreaM2} m²).`,
      type: 'hazmatpipe-q-flow',
      severity: 'low',
      metadata: { flowM3S, pipeAreaM2 },
      connections: conns,
      references: refs,
    },
  ];
}

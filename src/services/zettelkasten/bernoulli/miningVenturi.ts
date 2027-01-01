// SPDX-License-Identifier: MIT
// B.6 — Ventilación táctica en minería (efecto Venturi extracción gases).

import type { RiskNodePayload, RiskNodeSeverity } from '../types';
import { dynamicPressure, staticPressureDelta, venturiFlowRate } from '../../physics/bernoulliEngine';
import { assertFinite } from './finiteGuards';

const AIR_DENSITY_KG_M3 = 1.225;
/** Mínimo ACH por DS 594 Art. 32 / DS 132 Art. 75 (minería subterránea). */
const MIN_ACH_DS594 = 12;

export interface MiningTunnel {
  id: string;
  volumeM3: number;
  /** Área boca de túnel (m²). */
  inletAreaM2: number;
  /** Área garganta Venturi (m²). */
  throatAreaM2: number;
  /** ΔP Venturi (Pa). */
  deltaPPa: number;
}

export interface IoTSensorBundle {
  /** Identificador del sensor IoT principal. */
  sensorId: string;
  /** Concentración medida del gas crítico (ppm). */
  measuredPpm: number;
  /** Concentración OEL (ppm). */
  oelPpm: number;
}

/**
 * Wrap del existing `venturiFlowRate` con metadata IoT. Genera nodo cuando el
 * ACH calculado < 12 o el sensor IoT mide > OEL. Ref.: DS 594 Art. 32, DS 132
 * Art. 75.
 */
export function generateMiningExtractionNode(
  tunnel: MiningTunnel,
  sensors: IoTSensorBundle,
): RiskNodePayload | null {
  if (tunnel.volumeM3 <= 0) return null;
  if (tunnel.inletAreaM2 <= tunnel.throatAreaM2) return null;
  if (tunnel.deltaPPa < 0) return null;

  const flowM3S = venturiFlowRate(
    tunnel.inletAreaM2,
    tunnel.throatAreaM2,
    tunnel.deltaPPa,
    AIR_DENSITY_KG_M3,
  );
  const ach = (flowM3S * 3600) / tunnel.volumeM3;
  const ventilationOk = ach >= MIN_ACH_DS594;
  const sensorOk = sensors.measuredPpm <= sensors.oelPpm;
  if (ventilationOk && sensorOk) return null;

  const severity: RiskNodeSeverity = !sensorOk ? 'critical' : 'high';

  return {
    title: 'Ventilación de túnel insuficiente o gas sobre OEL',
    description: [
      `Túnel ${tunnel.id}: Q=${flowM3S.toFixed(3)} m³/s, ACH=${ach.toFixed(1)} (mín ${MIN_ACH_DS594}).`,
      `Sensor ${sensors.sensorId}: ${sensors.measuredPpm} ppm (OEL ${sensors.oelPpm} ppm).`,
      'Ref.: DS 594 Art. 32, DS 132 Art. 75.',
    ].join('\n'),
    type: 'mineventuri-alert',
    severity,
    metadata: {
      legacyGeneratorType: 'mining-extraction',
      flowM3S,
      ach,
      ventilationOk,
      sensorOk,
      measuredPpm: sensors.measuredPpm,
      oelPpm: sensors.oelPpm,
    },
    connections: [tunnel.id, sensors.sensorId],
    references: ['DS 594 Art. 32', 'DS 132 Art. 75'],
  };
}

/**
 * Z2 — Emite los 3 nodos canónicos de telemetría física Venturi minero
 * (`mineventuri-q-dynamic`, `mineventuri-dp-static`, `mineventuri-q-flow`).
 * Puro y validado con `finiteGuards` (sin auto-persistencia, Audit-P07).
 */
export function generateMiningVenturiTelemetryNodes(
  tunnel: MiningTunnel,
  sensors: IoTSensorBundle,
): RiskNodePayload[] {
  assertFinite(tunnel.volumeM3, 'tunnel.volumeM3');
  assertFinite(tunnel.inletAreaM2, 'tunnel.inletAreaM2');
  assertFinite(tunnel.throatAreaM2, 'tunnel.throatAreaM2');
  assertFinite(tunnel.deltaPPa, 'tunnel.deltaPPa');
  assertFinite(sensors.measuredPpm, 'sensors.measuredPpm');
  assertFinite(sensors.oelPpm, 'sensors.oelPpm');
  if (
    tunnel.volumeM3 <= 0 ||
    tunnel.throatAreaM2 <= 0 ||
    tunnel.inletAreaM2 <= tunnel.throatAreaM2 ||
    tunnel.deltaPPa < 0
  ) {
    return [];
  }

  const flowM3S = venturiFlowRate(
    tunnel.inletAreaM2,
    tunnel.throatAreaM2,
    tunnel.deltaPPa,
    AIR_DENSITY_KG_M3,
  );
  const vInletMs = flowM3S / tunnel.inletAreaM2;
  const vThroatMs = flowM3S / tunnel.throatAreaM2;
  const qDynamicPa = dynamicPressure(AIR_DENSITY_KG_M3, vThroatMs);
  const dpStaticPa = staticPressureDelta(AIR_DENSITY_KG_M3, vInletMs, vThroatMs);
  const ach = (flowM3S * 3600) / tunnel.volumeM3;
  const refs = ['DS 594 Art. 32', 'DS 132 Art. 75'];
  const conns = [tunnel.id, sensors.sensorId];

  return [
    {
      title: 'Presión dinámica en garganta Venturi minero',
      description: `Túnel ${tunnel.id}: q = ${qDynamicPa.toFixed(1)} Pa (v_garganta=${vThroatMs.toFixed(2)} m/s).`,
      type: 'mineventuri-q-dynamic',
      severity: 'low',
      metadata: { qDynamicPa, vThroatMs, vInletMs },
      connections: conns,
      references: refs,
    },
    {
      title: 'Diferencial estático ΔP en Venturi minero',
      description: `Túnel ${tunnel.id}: ΔP = ${dpStaticPa.toFixed(1)} Pa (medido ${tunnel.deltaPPa.toFixed(1)} Pa).`,
      type: 'mineventuri-dp-static',
      severity: 'low',
      metadata: { dpStaticPa, measuredDeltaPPa: tunnel.deltaPPa },
      connections: conns,
      references: refs,
    },
    {
      title: 'Caudal volumétrico de ventilación minera',
      description: `Túnel ${tunnel.id}: Q = ${flowM3S.toFixed(3)} m³/s (ACH=${ach.toFixed(1)}).`,
      type: 'mineventuri-q-flow',
      severity: ach < MIN_ACH_DS594 ? 'high' : 'low',
      metadata: { flowM3S, ach, measuredPpm: sensors.measuredPpm, oelPpm: sensors.oelPpm },
      connections: conns,
      references: refs,
    },
  ];
}

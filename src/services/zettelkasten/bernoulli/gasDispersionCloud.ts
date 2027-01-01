// SPDX-License-Identifier: MIT
// C.15 — Dispersión de nube de gas + zona de exclusión dinámica (Pasquill-Gifford).

import type { RiskNodePayload, RiskNodeSeverity } from '../types';
import { dynamicPressure, staticPressureDelta, windSpeedKmhToMs } from '../../physics/bernoulliEngine';
import { assertFinite } from './finiteGuards';

const AIR_DENSITY_KG_M3 = 1.225; // NIST air

export interface GasLeak {
  id: string;
  /** Tasa de fuga (kg/s). */
  releaseRateKgS: number;
  /** Concentración IDLH (mg/m³). NIOSH. */
  idlhMgM3: number;
  /** Densidad relativa del gas. */
  relativeDensity: number;
}

export interface DispersionWeather {
  windKmh: number;
  /** Clase de estabilidad Pasquill-Gifford (A más inestable, F más estable). */
  pasquillStability: 'A' | 'B' | 'C' | 'D' | 'E' | 'F';
}

export interface DispersionTerrain {
  id: string;
  /** Rugosidad (m). Urbano ≈ 1.0; campo ≈ 0.05. */
  roughnessM: number;
}

/** Coeficientes simplificados Pasquill-Gifford para σy a 1 km, planicie. */
const SIGMA_Y_COEFF: Record<DispersionWeather['pasquillStability'], number> = {
  A: 213, B: 156, C: 104, D: 68, E: 50.5, F: 34,
};

/**
 * Genera nodo `gas-dispersion` modelando una pluma Gaussiana simplificada.
 * Calcula radio de exclusión donde C ≥ IDLH. Ref.: DS 144/1961, MINSAL ATSDR.
 */
export function generateGasDispersionNode(
  leak: GasLeak,
  weather: DispersionWeather,
  terrain: DispersionTerrain,
): RiskNodePayload | null {
  if (leak.releaseRateKgS <= 0 || leak.idlhMgM3 <= 0) return null;
  if (weather.windKmh <= 0) return null;

  const vMs = windSpeedKmhToMs(weather.windKmh);
  const sigmaYCoeff = SIGMA_Y_COEFF[weather.pasquillStability];
  const roughnessFactor = Math.max(1, Math.log10(terrain.roughnessM * 100 + 1));

  // Radio de exclusión: distancia hasta donde C ≈ IDLH (mg/m³).
  // Aproximación: r = √(Q·1e6 / (π·v·IDLH·σy/100·roughness)).
  const idlhKgM3 = leak.idlhMgM3 / 1e6;
  const denom = Math.PI * vMs * idlhKgM3 * (sigmaYCoeff / 100) * roughnessFactor;
  if (denom <= 0) return null;
  const exclusionRadiusM = Math.sqrt(leak.releaseRateKgS / denom);

  if (!Number.isFinite(exclusionRadiusM) || exclusionRadiusM < 5) return null;

  const severity: RiskNodeSeverity = exclusionRadiusM > 200
    ? 'critical'
    : exclusionRadiusM > 50 ? 'high' : 'medium';

  return {
    title: 'Zona de exclusión dinámica por dispersión de gas tóxico',
    description: [
      `Fuga ${leak.id}: ${leak.releaseRateKgS.toFixed(3)} kg/s, ρ_rel=${leak.relativeDensity}.`,
      `Viento ${weather.windKmh} km/h, estabilidad Pasquill ${weather.pasquillStability}, terreno ${terrain.id} (z₀=${terrain.roughnessM} m).`,
      `Radio de exclusión IDLH: ${exclusionRadiusM.toFixed(0)} m.`,
      'Ref.: DS 144/1961, MINSAL ATSDR.',
    ].join('\n'),
    type: 'plumeflow-alert',
    severity,
    metadata: {
      legacyGeneratorType: 'gas-dispersion',
      windMs: vMs,
      sigmaYCoeff,
      exclusionRadiusM,
      idlhMgM3: leak.idlhMgM3,
    },
    connections: [leak.id, terrain.id],
    references: ['DS 144/1961', 'MINSAL ATSDR'],
  };
}

/**
 * PR F8-2 (Ola 4) — Emite los nodos climáticos canónicos de pluma Pasquill-Gifford
 * (`gas-dispersion-plume` + zona `plume-zone-red | orange | yellow`).
 */
export function generateGasDispersionPlumeNodes(
  leak: GasLeak,
  weather: DispersionWeather,
  terrain: DispersionTerrain,
): RiskNodePayload[] {
  const base = generateGasDispersionNode(leak, weather, terrain);
  if (!base) return [];
  const radius = Number(base.metadata.exclusionRadiusM ?? 0);
  const zoneType =
    radius > 200
      ? 'plume-zone-red'
      : radius > 50
        ? 'plume-zone-orange'
        : 'plume-zone-yellow';
  const plumeNode: RiskNodePayload = {
    ...base,
    type: 'gas-dispersion-plume',
    title: 'Pluma de dispersión de gas (Pasquill-Gifford)',
  };
  const zoneNode: RiskNodePayload = {
    ...base,
    type: zoneType,
    title:
      zoneType === 'plume-zone-red'
        ? 'Zona roja de pluma — exposición aguda probable'
        : zoneType === 'plume-zone-orange'
          ? 'Zona naranja de pluma — refugio en lugar'
          : 'Zona amarilla de pluma — vigilancia',
  };
  return [plumeNode, zoneNode];
}

/**
 * Z2 — Emite los 3 nodos canónicos de telemetría física de pluma de gas
 * (`plumeflow-q-dynamic`, `plumeflow-dp-static`, `plumeflow-q-flow`).
 * Puro y validado con `finiteGuards` (sin auto-persistencia, Audit-P07).
 */
export function generateGasDispersionTelemetryNodes(
  leak: GasLeak,
  weather: DispersionWeather,
  terrain: DispersionTerrain,
): RiskNodePayload[] {
  assertFinite(leak.releaseRateKgS, 'leak.releaseRateKgS');
  assertFinite(leak.idlhMgM3, 'leak.idlhMgM3');
  assertFinite(leak.relativeDensity, 'leak.relativeDensity');
  assertFinite(weather.windKmh, 'weather.windKmh');
  assertFinite(terrain.roughnessM, 'terrain.roughnessM');
  if (leak.releaseRateKgS <= 0 || leak.idlhMgM3 <= 0 || weather.windKmh <= 0) return [];

  const vMs = windSpeedKmhToMs(weather.windKmh);
  const rhoGas = AIR_DENSITY_KG_M3 * Math.max(leak.relativeDensity, 0.05);
  const qDynamicPa = dynamicPressure(rhoGas, vMs);
  const dpStaticPa = staticPressureDelta(rhoGas, 0, vMs);
  const flowM3S = leak.releaseRateKgS / rhoGas;
  const refs = ['DS 144/1961', 'MINSAL ATSDR'];

  return [
    {
      title: 'Presión dinámica de arrastre de pluma',
      description: `Fuga ${leak.id}: q = ${qDynamicPa.toFixed(1)} Pa (viento ${vMs.toFixed(2)} m/s, Pasquill ${weather.pasquillStability}).`,
      type: 'plumeflow-q-dynamic',
      severity: 'low',
      metadata: { leakId: leak.id, qDynamicPa, windMs: vMs, rhoGas },
      connections: [leak.id, terrain.id],
      references: refs,
    },
    {
      title: 'Diferencial estático ΔP de dispersión de pluma',
      description: `Fuga ${leak.id}: ΔP = ${dpStaticPa.toFixed(1)} Pa sobre terreno ${terrain.id}.`,
      type: 'plumeflow-dp-static',
      severity: 'low',
      metadata: { leakId: leak.id, dpStaticPa, roughnessM: terrain.roughnessM },
      connections: [leak.id, terrain.id],
      references: refs,
    },
    {
      title: 'Caudal volumétrico de emisión de pluma',
      description: `Fuga ${leak.id}: Q = ${flowM3S.toFixed(4)} m³/s (${leak.releaseRateKgS.toFixed(3)} kg/s).`,
      type: 'plumeflow-q-flow',
      severity: flowM3S > 0.5 ? 'high' : 'low',
      metadata: { leakId: leak.id, flowM3S, releaseRateKgS: leak.releaseRateKgS },
      connections: [leak.id, terrain.id],
      references: refs,
    },
  ];
}

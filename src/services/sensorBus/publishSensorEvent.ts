// Praeventio Guard — sensor-hook → sensorBus publish bridge (TODO.md §16.2.1).
//
// The 54 sensor hooks were islands: each fired its own toast/alert without
// correlation. This helper is the single, non-throwing entry point hooks use
// to publish their existing detections to the central bus so rules like
// "fall + inactivity + BLE disconnected → critical" can finally fire.
//
// Deliberately side-effectful (it writes to the singleton Zustand bus) — it
// lives NEXT TO the bus, not inside the pure correlation engine. The pure
// decision kernel is `manDownCorrelation.ts` (repo rule #9).

import { useSensorBus, type SensorKind, type SensorSeverity } from './sensorBus';
import { LOCAL_DEVICE_UID } from './manDownCorrelation';
import { randomId } from '../../utils/randomId';
import type {
  RiskNodePayload,
  SensorEnvironmentHazardZkNodeType,
  SensorIotZkNodeType,
} from '../zettelkasten/types';

export type SensorBusZkNodeType =
  | SensorIotZkNodeType
  | SensorEnvironmentHazardZkNodeType;

/**
 * PR F9-3 (Ola 5) — Explicit channel/agent/hazard key map for the 33 sensorBus
 * catalog IDs (11 environmental/air-quality/LEL + 6 geohazard + 16 IoT).
 */
export const SENSOR_META_CHANNEL_TO_ZK_TYPE: Readonly<Record<string, SensorBusZkNodeType>> = {
  pm10: 'air-quality-pm10',
  pm25: 'air-quality-pm25',
  co_air: 'air-quality-co',
  so2: 'air-quality-so2',
  no2: 'air-quality-no2',
  o3: 'air-quality-o3',
  humidity_extreme: 'humidity-extreme',
  baro_anomaly: 'pressure-anomaly-baro',
  noise_env: 'noise-environmental',
  vibration_env: 'vibration-environmental',
  lel_warning: 'lel-proximity-warning',
  soil_moisture: 'soil-moisture-saturation',
  frost_heave: 'frost-heave-zone',
  icefall: 'icefall-zone',
  rockfall: 'rockfall-zone',
  sinkhole: 'sinkhole-detected',
  permafrost_thaw: 'permafrost-thaw',
  iot_co: 'sensor-iot-co',
  iot_co2: 'sensor-iot-co2',
  iot_h2s: 'sensor-iot-h2s',
  iot_o2: 'sensor-iot-o2',
  iot_lel: 'sensor-iot-lel',
  iot_pm25: 'sensor-iot-pm25',
  iot_pm10: 'sensor-iot-pm10',
  iot_noise: 'sensor-iot-noise',
  iot_vibration: 'sensor-iot-vibration',
  iot_temperatura: 'sensor-iot-temperatura',
  iot_humedad: 'sensor-iot-humedad',
  iot_presion: 'sensor-iot-presion',
  iot_flujo: 'sensor-iot-flujo',
  iot_piezometro: 'sensor-iot-piezometro',
  iot_uv: 'sensor-iot-uv',
  iot_radiacion: 'sensor-iot-radiacion',
};

export interface PublishSensorEventInput {
  kind: SensorKind;
  severity: SensorSeverity;
  /** Worker uid when an auth context is available; defaults to LOCAL_DEVICE_UID. */
  workerUid?: string | null;
  /** Project id when available; defaults to LOCAL_DEVICE_UID. */
  projectId?: string | null;
  value?: number;
  unit?: string;
  meta?: Record<string, unknown>;
}

/**
 * Publishes one sensor event to the singleton bus. NEVER throws: a corrupted
 * correlation layer must not break the local alarm/sensor flow that called us
 * (life-safety first — the bus only ADDS confidence, it is never a gate).
 */
export function publishSensorEvent(
  input: PublishSensorEventInput,
  at: Date = new Date(),
): void {
  try {
    useSensorBus.getState().publishReading(
      {
        readingId: randomId(),
        kind: input.kind,
        severity: input.severity,
        workerUid: input.workerUid ?? LOCAL_DEVICE_UID,
        projectId: input.projectId ?? LOCAL_DEVICE_UID,
        value: input.value,
        unit: input.unit,
        at: at.toISOString(),
        meta: input.meta,
      },
      at,
    );
  } catch {
    // Swallow on purpose — see contract above.
  }
}

/**
 * Resolves the canonical ZK node ID for an environmental/IoT sensor event.
 * Returns `null` for personal/device-only kinds (`heart_rate`, `gps`, `battery`,
 * `fall`, `inactivity`, `ble_proximity`, `lone_worker_panic`, `device_mode`).
 */
export function classifySensorZkType(
  input: Pick<PublishSensorEventInput, 'kind' | 'meta'>,
): SensorBusZkNodeType | null {
  const meta = input.meta;
  if (meta) {
    for (const key of ['channel', 'agent', 'hazard'] as const) {
      const candidate = meta[key];
      if (
        typeof candidate === 'string' &&
        Object.hasOwn(SENSOR_META_CHANNEL_TO_ZK_TYPE, candidate)
      ) {
        return SENSOR_META_CHANNEL_TO_ZK_TYPE[candidate];
      }
    }
  }
  switch (input.kind) {
    case 'gas':
      return 'sensor-iot-lel';
    case 'oxygen':
      return 'sensor-iot-o2';
    case 'noise':
      return 'sensor-iot-noise';
    case 'temperature':
    case 'wbgt':
      return 'sensor-iot-temperatura';
    case 'pressure':
      return 'sensor-iot-presion';
    default:
      return null;
  }
}

/**
 * PR F9-3 (Ola 5) — Pure, anti-flood, zero-PII ZK node builder for sensorBus.
 *
 * Gates:
 * - Anti-flood: returns `null` when `severity === 'info'` (never emits 1 Hz ticks).
 * - Project scoping: returns `null` when `projectId` is missing or `LOCAL_DEVICE_UID`.
 * - Privacy: NEVER copies `workerUid` or raw GPS (`lat`/`lng`).
 */
export function buildSensorEventZkNode(
  input: PublishSensorEventInput,
): RiskNodePayload | null {
  if (input.severity === 'info') return null;
  if (!input.projectId || input.projectId === LOCAL_DEVICE_UID) return null;

  const type = classifySensorZkType(input);
  if (!type) return null;

  const channel =
    typeof input.meta?.channel === 'string' && input.meta.channel.length > 0
      ? input.meta.channel
      : undefined;
  const readingText =
    typeof input.value === 'number' && Number.isFinite(input.value)
      ? ` (${input.value}${typeof input.unit === 'string' && input.unit ? ` ${input.unit}` : ''})`
      : '';

  return {
    type,
    severity: input.severity === 'critical' ? 'critical' : 'high',
    title: `Alerta de sensor: ${type}`,
    description: `Umbral ${input.severity} superado en canal ${input.kind}${readingText}.`,
    metadata: {
      sensorKind: input.kind,
      ...(typeof input.value === 'number' && Number.isFinite(input.value)
        ? { value: input.value }
        : {}),
      ...(typeof input.unit === 'string' && input.unit.length > 0
        ? { unit: input.unit }
        : {}),
      ...(channel ? { channel } : {}),
    },
    connections: [input.projectId],
    references: ['DS-594'],
  };
}

// SPDX-License-Identifier: MIT
// Etapa 9A #12 (Hy3-architect-oleada-1) — regression & adversarial tests for
// battery / BLE readings published outside `publishSensorEvent` with
// `workerUid: null` (or empty/undefined) and/or unscoped `projectId`.

import { describe, it, expect } from 'vitest';
import type { SensorReading } from './sensorBus';
import {
  evaluateManDownEvidence,
  LOCAL_DEVICE_UID,
  REASON_BATTERY_CRITICAL,
  REASON_BLE_DISCONNECTED,
  REASON_IMMOBILITY,
  REASON_IMPACT,
} from './manDownCorrelation';

const NOW = new Date('2026-12-31T12:00:00.000Z');

function makeReading(
  overrides: Omit<Partial<SensorReading>, 'workerUid' | 'projectId'> & {
    workerUid?: string | null;
    projectId?: string | null;
  },
): SensorReading {
  return {
    readingId: `r-${Math.random().toString(36).slice(2, 8)}`,
    kind: 'fall',
    workerUid: 'w1',
    projectId: 'proj-1',
    severity: 'critical',
    at: NOW.toISOString(),
    ...overrides,
  } as unknown as SensorReading;
}

describe('manDownCorrelation — Etapa 9A #12 (workerUid: null outside bridge)', () => {
  it.each([null, undefined, ''] as const)(
    'correlates critical battery reading with workerUid=%s and projectId=LOCAL_DEVICE_UID to critical',
    (rawUid) => {
      const events: SensorReading[] = [
        makeReading({ kind: 'fall', workerUid: 'w1', projectId: 'proj-1' }),
        makeReading({ kind: 'inactivity', workerUid: 'w1', projectId: 'proj-1', severity: 'warning' }),
        makeReading({ kind: 'battery', workerUid: rawUid, projectId: LOCAL_DEVICE_UID, severity: 'critical' }),
      ];

      const out = evaluateManDownEvidence(events, NOW, { workerUid: 'w1', projectId: 'proj-1' });
      expect(out.level).toBe('critical');
      expect(out.reasons).toEqual([REASON_IMPACT, REASON_IMMOBILITY, REASON_BATTERY_CRITICAL]);
    },
  );

  it('correlates critical battery with both workerUid=null and projectId=null without breaking legacy project inference', () => {
    const events: SensorReading[] = [
      makeReading({ kind: 'fall', workerUid: 'w1', projectId: 'proj-1' }),
      makeReading({ kind: 'inactivity', workerUid: 'w1', projectId: 'proj-1', severity: 'warning' }),
      makeReading({ kind: 'battery', workerUid: null, projectId: null, severity: 'critical' }),
    ];

    // Legacy call omitting explicit projectId — must still infer 'proj-1' cleanly.
    const out = evaluateManDownEvidence(events, NOW, { workerUid: 'w1' });
    expect(out.level).toBe('critical');
    expect(out.reasons).toContain(REASON_BATTERY_CRITICAL);
  });

  it('correlates BLE disconnection with workerUid=null and matching projectId to critical', () => {
    const events: SensorReading[] = [
      makeReading({ kind: 'fall', workerUid: 'w1', projectId: 'proj-1' }),
      makeReading({ kind: 'inactivity', workerUid: 'w1', projectId: 'proj-1', severity: 'warning' }),
      makeReading({ kind: 'ble_proximity', workerUid: null, projectId: 'proj-1', severity: 'warning' }),
    ];

    const out = evaluateManDownEvidence(events, NOW, { workerUid: 'w1', projectId: 'proj-1' });
    expect(out.level).toBe('critical');
    expect(out.reasons).toContain(REASON_BLE_DISCONNECTED);
  });

  it('preserves cross-project isolation: battery with workerUid=null from a foreign project is rejected', () => {
    const events: SensorReading[] = [
      makeReading({ kind: 'fall', workerUid: 'w1', projectId: 'proj-B' }),
      makeReading({ kind: 'inactivity', workerUid: 'w1', projectId: 'proj-B', severity: 'warning' }),
      makeReading({ kind: 'battery', workerUid: null, projectId: 'proj-A', severity: 'critical' }),
    ];

    const out = evaluateManDownEvidence(events, NOW, { workerUid: 'w1', projectId: 'proj-B' });
    expect(out.level).toBe('suspect');
    expect(out.reasons).not.toContain(REASON_BATTERY_CRITICAL);
  });

  it('preserves worker isolation: battery belonging to another workerUid is never attributed to w1', () => {
    const events: SensorReading[] = [
      makeReading({ kind: 'fall', workerUid: 'w1', projectId: 'proj-1' }),
      makeReading({ kind: 'inactivity', workerUid: 'w1', projectId: 'proj-1', severity: 'warning' }),
      makeReading({ kind: 'battery', workerUid: 'w-other', projectId: 'proj-1', severity: 'critical' }),
    ];

    const out = evaluateManDownEvidence(events, NOW, { workerUid: 'w1', projectId: 'proj-1' });
    expect(out.level).toBe('suspect');
    expect(out.reasons).not.toContain(REASON_BATTERY_CRITICAL);
  });

  it.each(['fall', 'inactivity'] as const)(
    'never allows %s with workerUid=null to spoof worker-bound evidence',
    (kind) => {
      const events: SensorReading[] = [
        makeReading({ kind: 'fall', workerUid: kind === 'fall' ? null : 'w1', projectId: 'proj-1' }),
        makeReading({
          kind: 'inactivity',
          workerUid: kind === 'inactivity' ? null : 'w1',
          projectId: 'proj-1',
          severity: 'warning',
        }),
        makeReading({ kind: 'battery', workerUid: null, projectId: LOCAL_DEVICE_UID, severity: 'critical' }),
      ];

      const out = evaluateManDownEvidence(events, NOW, { workerUid: 'w1', projectId: 'proj-1' });
      expect(out.level).not.toBe('critical');
    },
  );
});

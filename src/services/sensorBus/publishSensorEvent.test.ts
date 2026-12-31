// Praeventio Guard — publishSensorEvent tests (TODO.md §16.2.1 wiring).
//
// Thin non-throwing bridge that sensor hooks use to publish readings to the
// singleton bus. It must NEVER break a sensor flow (life-safety: local alarms
// keep working even if the correlation layer misbehaves).

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { useSensorBus } from './sensorBus';
import { LOCAL_DEVICE_UID } from './manDownCorrelation';
import {
  publishSensorEvent,
  SENSOR_META_CHANNEL_TO_ZK_TYPE,
  classifySensorZkType,
  buildSensorEventZkNode,
} from './publishSensorEvent';

beforeEach(() => {
  useSensorBus.getState().reset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('publishSensorEvent', () => {
  it('publishes a reading to the singleton bus with the given identity', () => {
    publishSensorEvent({
      kind: 'gps',
      severity: 'info',
      workerUid: 'w1',
      projectId: 'p1',
      value: 12,
      unit: 'm',
      meta: { lat: -33.45, lng: -70.66 },
    });
    const r = useSensorBus.getState().readings.get(JSON.stringify(['p1', 'w1', 'gps']));
    expect(r).toBeDefined();
    expect(r?.projectId).toBe('p1');
    expect(r?.severity).toBe('info');
    expect(r?.value).toBe(12);
    expect(r?.unit).toBe('m');
    expect(r?.meta).toEqual({ lat: -33.45, lng: -70.66 });
    expect(r?.readingId).toBeTruthy();
    expect(Number.isFinite(new Date(r!.at).getTime())).toBe(true);
  });

  it('defaults workerUid/projectId to the LOCAL_DEVICE_UID sentinel when no auth context', () => {
    publishSensorEvent({ kind: 'ble_proximity', severity: 'warning' });
    const r = useSensorBus.getState().readings.get(JSON.stringify([LOCAL_DEVICE_UID, LOCAL_DEVICE_UID, 'ble_proximity']));
    expect(r).toBeDefined();
    expect(r?.projectId).toBe(LOCAL_DEVICE_UID);
  });

  it('treats explicit null identity the same as missing identity', () => {
    publishSensorEvent({ kind: 'battery', severity: 'critical', workerUid: null, projectId: null });
    expect(
      useSensorBus.getState().readings.get(JSON.stringify([LOCAL_DEVICE_UID, LOCAL_DEVICE_UID, 'battery'])),
    ).toBeDefined();
  });

  it('generates unique reading ids per publish', () => {
    publishSensorEvent({ kind: 'fall', severity: 'critical', workerUid: 'w1' });
    const first = useSensorBus.getState().readings.get(JSON.stringify([LOCAL_DEVICE_UID, 'w1', 'fall']));
    publishSensorEvent({ kind: 'fall', severity: 'critical', workerUid: 'w1' });
    const second = useSensorBus.getState().readings.get(JSON.stringify([LOCAL_DEVICE_UID, 'w1', 'fall']));
    expect(first?.readingId).not.toBe(second?.readingId);
  });

  it('never throws even if the bus itself throws (sensor flows must survive)', () => {
    const spy = vi.spyOn(useSensorBus, 'getState').mockImplementation(() => {
      throw new Error('bus corrupted');
    });
    expect(() =>
      publishSensorEvent({ kind: 'gps', severity: 'info', workerUid: 'w1' }),
    ).not.toThrow();
    spy.mockRestore();
  });
});

describe('classifySensorZkType & buildSensorEventZkNode (PR F9-3)', () => {
  it('reaches all 33 canonical IoT/environmental/geohazard IDs via meta channel', () => {
    const entries = Object.entries(SENSOR_META_CHANNEL_TO_ZK_TYPE);
    expect(entries).toHaveLength(33);
    for (const [channel, expectedType] of entries) {
      expect(classifySensorZkType({ kind: 'gas', meta: { channel } })).toBe(expectedType);
      const node = buildSensorEventZkNode({
        kind: 'gas',
        severity: 'warning',
        projectId: 'p1',
        value: 42,
        unit: 'ppm',
        meta: { channel },
      });
      expect(node?.type).toBe(expectedType);
      expect(node?.severity).toBe('high');
    }
  });

  it('applies anti-flood severity gate (info -> null) and project isolation gate', () => {
    expect(
      buildSensorEventZkNode({ kind: 'gas', severity: 'info', projectId: 'p1' }),
    ).toBeNull();
    expect(
      buildSensorEventZkNode({ kind: 'gas', severity: 'critical', projectId: null }),
    ).toBeNull();
    expect(
      buildSensorEventZkNode({
        kind: 'gas',
        severity: 'critical',
        projectId: LOCAL_DEVICE_UID,
      }),
    ).toBeNull();
    expect(
      buildSensorEventZkNode({ kind: 'gps', severity: 'critical', projectId: 'p1' }),
    ).toBeNull();
  });

  it('never leaks workerUid or raw GPS coords and guards against Object.prototype keys', () => {
    expect(
      classifySensorZkType({ kind: 'gps', meta: { channel: 'toString' } }),
    ).toBeNull();
    const node = buildSensorEventZkNode({
      kind: 'gas',
      severity: 'critical',
      projectId: 'p1',
      workerUid: 'secret-worker-uid',
      value: 25,
      unit: '%LEL',
      meta: { channel: 'iot_lel', lat: -33.45123, lng: -70.66987 },
    });
    expect(node?.type).toBe('sensor-iot-lel');
    expect(node?.severity).toBe('critical');
    const serialized = JSON.stringify(node);
    expect(serialized).not.toContain('secret-worker-uid');
    expect(serialized).not.toContain('-33.45123');
    expect(serialized).not.toContain('-70.66987');
  });
});

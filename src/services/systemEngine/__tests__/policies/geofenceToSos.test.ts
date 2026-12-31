import { describe, expect, it } from 'vitest';

import { geofenceToSosPolicy, buildGeofenceZkNode } from '../../policies/geofenceToSos';
import type { EventOfType } from '../../eventTypes';
import type { Action, PolicyContext } from '../../policies/policy.types';

const mkEvent = (
  overrides: Partial<EventOfType<'geofence_crossed'>['payload']> = {},
): EventOfType<'geofence_crossed'> => ({
  id: 'evt',
  tenantId: 'tA',
  projectId: 'pA',
  ts: 1,
  idempotencyKey: 'k',
  type: 'geofence_crossed',
  payload: {
    workerId: 'w1',
    projectId: 'pA',
    zoneId: 'z1',
    zoneName: 'Bodega ácidos',
    zoneType: 'HAZMAT',
    direction: 'enter',
    lat: 0,
    lng: 0,
    ...overrides,
  },
});

const ctx: PolicyContext = {
  tenantId: 'tA',
  projectId: 'pA',
  isFeatureEnabled: () => true,
  hasActiveEmergency: () => false,
};

describe('geofenceToSos policy', () => {
  it('escalates HAZMAT enter to a SOS', async () => {
    const actions = await geofenceToSosPolicy.evaluate(mkEvent(), ctx);
    expect(actions.find((a) => a.kind === 'trigger_emergency')).toBeDefined();
  });

  it('escalates HAZMAT entry without the removed notify_contacts action', () => {
    const actions = geofenceToSosPolicy.evaluate(
      { type: 'geofence_crossed', payload: {
        workerId: 'w1', projectId: 'p1', zoneId: 'z1', zoneName: 'Bodega Cl2',
        zoneType: 'HAZMAT', direction: 'enter',
      } } as any,
      { hasActiveEmergency: () => false } as any,
    );
    const kinds = (actions as Action[]).map((a) => a.kind);
    expect(kinds).toContain('trigger_emergency');
    expect(kinds).toContain('audit');
    expect(kinds).not.toContain('notify_contacts');
  });

  it('escalates RESTRICTED enter to a SOS with unauthorized_zone type', async () => {
    const actions = await geofenceToSosPolicy.evaluate(mkEvent({ zoneType: 'RESTRICTED' }), ctx);
    const trigger = actions.find((a) => a.kind === 'trigger_emergency');
    expect(trigger).toBeDefined();
    if (trigger?.kind === 'trigger_emergency') {
      expect(trigger.emergencyType).toBe('unauthorized_zone');
    }
  });

  it('only warns on DANGER zones (no SOS)', async () => {
    const actions = await geofenceToSosPolicy.evaluate(mkEvent({ zoneType: 'DANGER' }), ctx);
    expect(actions.find((a) => a.kind === 'trigger_emergency')).toBeUndefined();
    expect(actions.find((a) => a.kind === 'notify_user')).toBeDefined();
  });

  it('skips on direction=exit', async () => {
    const actions = await geofenceToSosPolicy.evaluate(mkEvent({ direction: 'exit' }), ctx);
    expect(actions).toHaveLength(0);
  });

  it('audits the skip when an emergency is already active', async () => {
    const skipCtx: PolicyContext = { ...ctx, hasActiveEmergency: () => true };
    const actions = await geofenceToSosPolicy.evaluate(mkEvent(), skipCtx);
    expect(actions.find((a) => a.kind === 'trigger_emergency')).toBeUndefined();
    expect(actions.find((a) => a.kind === 'audit')).toBeDefined();
  });

  it('PR F9-2: buildGeofenceZkNode classifies enter/exit/restricted without leaking workerId', () => {
    const restricted = buildGeofenceZkNode({
      projectId: 'pA',
      zoneId: 'z1',
      zoneName: 'Bodega ácidos',
      zoneType: 'HAZMAT',
      direction: 'enter',
    });
    const entry = buildGeofenceZkNode({
      projectId: 'pA',
      zoneId: 'z2',
      zoneName: 'Sector grúas',
      zoneType: 'DANGER',
      direction: 'enter',
    });
    const exit = buildGeofenceZkNode({
      projectId: 'pA',
      zoneId: 'z1',
      zoneName: 'Bodega ácidos',
      zoneType: 'HAZMAT',
      direction: 'exit',
    });
    expect(restricted.type).toBe('geofence-restricted-zone-violation');
    expect(restricted.severity).toBe('critical');
    expect(entry.type).toBe('geofence-breach-entry');
    expect(entry.severity).toBe('high');
    expect(exit.type).toBe('geofence-breach-exit');
    expect(exit.severity).toBe('medium');
    expect(JSON.stringify([restricted, entry, exit])).not.toContain('workerId');
  });
});

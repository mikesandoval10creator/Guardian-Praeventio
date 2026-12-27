import { afterEach, describe, expect, it } from 'vitest';

import {
  ZK_HEALTH_CRITICAL_THRESHOLD,
  ZK_HEALTH_WARNING_THRESHOLD,
  zettelkastenHealthPolicy,
} from '../../policies/zettelkastenHealthPolicy';
import { __resetRegistryForTests, registerPolicy } from '../../policies';
import { decide } from '../../decisionEngine';
import type { EventOfType } from '../../eventTypes';
import type { Action, PolicyContext } from '../../policies/policy.types';

const ctx: PolicyContext = {
  tenantId: 'tA',
  projectId: 'pA',
  isFeatureEnabled: () => true,
  hasActiveEmergency: () => false,
};

const mkEvent = (
  payloadOverrides: Partial<EventOfType<'zettelkasten_health_changed'>['payload']> = {},
  envelopeOverrides: Partial<Pick<EventOfType<'zettelkasten_health_changed'>, 'actorUid'>> = {},
): EventOfType<'zettelkasten_health_changed'> => ({
  id: 'evt',
  tenantId: 'tA',
  projectId: 'pA',
  actorUid: null,
  ts: 1,
  idempotencyKey: 'k',
  type: 'zettelkasten_health_changed',
  payload: {
    projectId: 'pA',
    score: 50,
    components: 2,
    cycles: 0,
    hasEulerianPath: false,
    hasEulerianCycle: false,
    ...payloadOverrides,
  },
  ...envelopeOverrides,
});

const findAction = <K extends Action['kind']>(actions: Action[], kind: K) =>
  actions.find((a) => a.kind === kind) as Extract<Action, { kind: K }> | undefined;

afterEach(() => {
  __resetRegistryForTests();
});

describe('zettelkastenHealthPolicy', () => {
  it('returns no actions when score meets or exceeds the warning threshold', async () => {
    expect(
      await zettelkastenHealthPolicy.evaluate(mkEvent({ score: ZK_HEALTH_WARNING_THRESHOLD }), ctx),
    ).toEqual([]);
    expect(
      await zettelkastenHealthPolicy.evaluate(mkEvent({ score: 85, components: 1 }), ctx),
    ).toEqual([]);
  });

  it('emits warning notification and degraded audit when 40 <= score < 60', async () => {
    const actions = await zettelkastenHealthPolicy.evaluate(
      mkEvent({ score: 59, components: 2, cycles: 1, hasEulerianPath: true }),
      ctx,
    );

    expect(actions).toHaveLength(2);
    const notify = findAction(actions, 'notify_user');
    const audit = findAction(actions, 'audit');

    expect(notify?.severity).toBe('warning');
    expect(notify?.userId).toBe('pA');
    expect(notify?.message).toContain('59/100');
    expect(notify?.message).toContain('2 componentes desconectados');

    expect(audit?.action).toBe('systemEngine.zettelkasten_health.degraded');
    expect(audit?.resourceId).toBe('pA');
    expect(audit?.metadata).toEqual({
      projectId: 'pA',
      score: 59,
      components: 2,
      cycles: 1,
      hasEulerianPath: true,
      hasEulerianCycle: false,
      threshold: ZK_HEALTH_WARNING_THRESHOLD,
    });

    const boundaryActions = await zettelkastenHealthPolicy.evaluate(
      mkEvent({ score: ZK_HEALTH_CRITICAL_THRESHOLD, components: 1 }),
      ctx,
    );
    expect(findAction(boundaryActions, 'notify_user')?.severity).toBe('warning');
    expect(findAction(boundaryActions, 'notify_user')?.message).not.toContain('componentes desconectados');
  });

  it('emits error notification and critical audit when score < 40', async () => {
    const actions = await zettelkastenHealthPolicy.evaluate(
      mkEvent({ score: 39, components: 4 }, { actorUid: 'u-supervisor' }),
      ctx,
    );

    expect(actions).toHaveLength(2);
    const notify = findAction(actions, 'notify_user');
    const audit = findAction(actions, 'audit');

    expect(notify?.severity).toBe('error');
    expect(notify?.userId).toBe('u-supervisor');
    expect(notify?.message).toContain('39/100');
    expect(notify?.message).toContain('4 componentes desconectados');

    expect(audit?.action).toBe('systemEngine.zettelkasten_health.critical');
    expect(audit?.resourceId).toBe('pA');
    expect(audit?.metadata).toMatchObject({
      projectId: 'pA',
      score: 39,
      components: 4,
      threshold: ZK_HEALTH_CRITICAL_THRESHOLD,
    });
  });

  it('routes zettelkasten_health_changed through decisionEngine when registered', async () => {
    registerPolicy(zettelkastenHealthPolicy);
    const result = await decide(mkEvent({ score: 25, components: 3 }), ctx);

    expect(result.matched).toBe(1);
    expect(result.errors).toEqual([]);
    expect(findAction(result.actions, 'notify_user')?.severity).toBe('error');
    expect(findAction(result.actions, 'audit')?.action).toBe(
      'systemEngine.zettelkasten_health.critical',
    );
  });
});

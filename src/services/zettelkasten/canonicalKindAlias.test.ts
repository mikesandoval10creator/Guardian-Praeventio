import { describe, expect, it } from 'vitest';
import {
  resolveCanonicalKind,
  resolveEffectiveCanonicalKind,
} from './canonicalKindAlias';

describe('canonicalKindAlias', () => {
  it('resolveCanonicalKind homologa los alias conocidos (incluidos los 15 Bernoulli) y protege contra Object.prototype', () => {
    expect(resolveCanonicalKind('investigation-opened')).toBe('incident-investigation-opened');
    expect(resolveCanonicalKind('lesson-published')).toBe('lessons-learned-published');
    expect(resolveCanonicalKind('hidrante-pressure')).toBe('hydrant-alert');
    expect(resolveCanonicalKind('misting-suppression')).toBe('misting-alert');
    expect(resolveCanonicalKind('scaffold-uplift')).toBe('uplift-alert');
    expect(resolveCanonicalKind('confined-space-vent')).toBe('hvac-alert');
    expect(resolveCanonicalKind('gas-leak-anomaly')).toBe('gasleak-alert');
    expect(resolveCanonicalKind('mining-extraction')).toBe('mineventuri-alert');
    expect(resolveCanonicalKind('hazmat-pipe')).toBe('hazmatpipe-alert');
    expect(resolveCanonicalKind('structural-wind')).toBe('windload-alert');
    expect(resolveCanonicalKind('respirator-fatigue')).toBe('respirator-alert');
    expect(resolveCanonicalKind('pulmonary-altitude')).toBe('altitude-resp-alert');
    expect(resolveCanonicalKind('micro-wind-energy')).toBe('microwind-alert');
    expect(resolveCanonicalKind('slope-stability')).toBe('soilflow-alert');
    expect(resolveCanonicalKind('slam-mesh')).toBe('slamflow-alert');
    expect(resolveCanonicalKind('dike-hydrostatic')).toBe('damflow-alert');
    expect(resolveCanonicalKind('gas-dispersion')).toBe('plumeflow-alert');
    expect(resolveCanonicalKind('comite-paritario-acta')).toBe('acta-cphs');
    expect(resolveCanonicalKind('ergonomics-assessment')).toBe('ergonomics-assessment');
    expect(resolveCanonicalKind('toString')).toBe('toString');
    expect(resolveCanonicalKind('constructor')).toBe('constructor');
  });

  it('resolveEffectiveCanonicalKind prioriza canonicalKind moderno y usa flowStage para históricos EPP', () => {
    expect(resolveEffectiveCanonicalKind('ergonomics-assessment')).toBe('ergonomics-assessment');
    expect(resolveEffectiveCanonicalKind('safety-learning', 'epp-inspection-event')).toBe(
      'epp-inspection-event',
    );
    expect(resolveEffectiveCanonicalKind('safety-learning', '')).toBe('safety-learning');
    expect(resolveEffectiveCanonicalKind(undefined, 'purchase-order-signed')).toBe(
      'purchase-order-signed',
    );
    expect(resolveEffectiveCanonicalKind(undefined, undefined)).toBeNull();
    expect(resolveEffectiveCanonicalKind(null, '   ')).toBeNull();
    expect(resolveEffectiveCanonicalKind('', '')).toBeNull();
  });
});

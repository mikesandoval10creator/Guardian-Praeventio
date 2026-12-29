import { describe, expect, it } from 'vitest';
import {
  resolveCanonicalKind,
  resolveEffectiveCanonicalKind,
} from './canonicalKindAlias';

describe('canonicalKindAlias', () => {
  it('resolveCanonicalKind homologa los 2 alias conocidos y protege contra Object.prototype', () => {
    expect(resolveCanonicalKind('investigation-opened')).toBe('incident-investigation-opened');
    expect(resolveCanonicalKind('lesson-published')).toBe('lessons-learned-published');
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

// Unit tests for `deriveModule` in `useZettelkastenIntelligence.ts`
// (ticket 439aa66d-73fe-81a2-a79c-cf2c0c4441bc — Audit-P20).

import { describe, expect, it } from 'vitest';
import { deriveModule } from './useZettelkastenIntelligence';

describe('useZettelkastenIntelligence — deriveModule', () => {
  it('maps /driving and sub-routes to safe_driving', () => {
    expect(deriveModule('/driving')).toBe('safe_driving');
    expect(deriveModule('/driving/route')).toBe('safe_driving');
  });

  it('keeps /driving-incidents and /safe-driving mapped to safe_driving', () => {
    expect(deriveModule('/driving-incidents')).toBe('safe_driving');
    expect(deriveModule('/safe-driving')).toBe('safe_driving');
  });

  it('maps unrelated routes to dashboard', () => {
    expect(deriveModule('/')).toBe('dashboard');
    expect(deriveModule('/settings')).toBe('dashboard');
  });
});

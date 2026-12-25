// Praeventio Guard — Unit tests for the pure `decideLockBranch` state machine.
// Covers the full 8-case decision matrix shared by `withIdempotency` and
// `acquireWebpayIdempotencyLock` without requiring Firestore or mocks.

import { describe, expect, it } from 'vitest';
import { decideLockBranch } from './decideLockBranch.js';

const STALE_MS = 5 * 60 * 1000;
const NOW_MS = 1_700_000_000_000;

function snapOf(data: Record<string, unknown> | null) {
  return {
    exists: data !== null,
    data: () => (data === null ? undefined : data),
  };
}

describe('decideLockBranch', () => {
  it('returns fresh when the document does not exist', () => {
    expect(
      decideLockBranch({
        snap: snapOf(null),
        nowMs: NOW_MS,
        staleAfterMs: STALE_MS,
      }),
    ).toEqual({ kind: 'fresh' });
  });

  it('returns duplicate with full stored data when status is done', () => {
    const stored = {
      status: 'done',
      result: { ok: true },
      outcome: 'paid',
      invoiceId: 'inv-1',
    };
    expect(
      decideLockBranch({
        snap: snapOf(stored),
        nowMs: NOW_MS,
        staleAfterMs: STALE_MS,
      }),
    ).toEqual({ kind: 'duplicate', data: stored });
  });

  it('returns in-flight when status is in_progress and lock is fresh (< staleAfterMs)', () => {
    expect(
      decideLockBranch({
        snap: snapOf({ status: 'in_progress', lockedAtMs: NOW_MS - 60_000 }),
        nowMs: NOW_MS,
        staleAfterMs: STALE_MS,
      }),
    ).toEqual({ kind: 'in-flight' });
  });

  it('returns stale-steal when status is in_progress and ageMs > staleAfterMs', () => {
    expect(
      decideLockBranch({
        snap: snapOf({
          status: 'in_progress',
          lockedAtMs: NOW_MS - STALE_MS - 1_000,
        }),
        nowMs: NOW_MS,
        staleAfterMs: STALE_MS,
      }),
    ).toEqual({ kind: 'stale-steal' });
  });

  it('returns stale-steal when status is in_progress and lockedAtMs is 0', () => {
    expect(
      decideLockBranch({
        snap: snapOf({ status: 'in_progress', lockedAtMs: 0 }),
        nowMs: NOW_MS,
        staleAfterMs: STALE_MS,
      }),
    ).toEqual({ kind: 'stale-steal' });
  });

  it('returns stale-steal when status is in_progress and lockedAtMs is missing', () => {
    expect(
      decideLockBranch({
        snap: snapOf({ status: 'in_progress' }),
        nowMs: NOW_MS,
        staleAfterMs: STALE_MS,
      }),
    ).toEqual({ kind: 'stale-steal' });
  });

  it('falls through defensively to fresh on unknown status values', () => {
    expect(
      decideLockBranch({
        snap: snapOf({ status: 'weird' }),
        nowMs: NOW_MS,
        staleAfterMs: STALE_MS,
      }),
    ).toEqual({ kind: 'fresh' });
  });

  it('enforces strict less-than at the staleness boundary (ageMs === staleAfterMs -> stale-steal; -1ms -> in-flight)', () => {
    expect(
      decideLockBranch({
        snap: snapOf({ status: 'in_progress', lockedAtMs: NOW_MS - STALE_MS }),
        nowMs: NOW_MS,
        staleAfterMs: STALE_MS,
      }),
    ).toEqual({ kind: 'stale-steal' });

    expect(
      decideLockBranch({
        snap: snapOf({
          status: 'in_progress',
          lockedAtMs: NOW_MS - STALE_MS + 1,
        }),
        nowMs: NOW_MS,
        staleAfterMs: STALE_MS,
      }),
    ).toEqual({ kind: 'in-flight' });
  });
});

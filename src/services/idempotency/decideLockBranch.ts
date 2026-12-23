// Praeventio Guard — Shared lock-branch decision core for lock-then-complete
// idempotency consumers (`withIdempotency` and `acquireWebpayIdempotencyLock`).
//
// Hy3-audit (3c3aa66d-73fe-8148-a762-fdb29b68cdf1): both billing idempotency
// helpers previously duplicated the exact same 4-way branch tree (absent /
// done / in_progress fresh / in_progress stale), risking divergence whenever
// a security fix (staleness boundary, legacy missing lockedAtMs, defensive
// fallthrough) landed in only one copy.
//
// This module is intentionally pure (zero Firestore / Express / I/O): each
// consumer keeps its own transport, TTL representation, and return contract,
// while delegating the state-machine decision to this single source of truth.

export type LockDecision =
  | { kind: 'duplicate'; data: Record<string, unknown> }
  | { kind: 'in-flight' }
  | { kind: 'stale-steal' }
  | { kind: 'fresh' };

export interface DecideLockBranchArgs {
  /** Snapshot returned by `tx.get(ref)` or `ref.get()`. */
  snap: {
    exists: boolean;
    data(): Record<string, unknown> | undefined;
  };
  /** Current epoch time in milliseconds. */
  nowMs: number;
  /** Staleness window in milliseconds; ageMs >= staleAfterMs is stealable. */
  staleAfterMs: number;
}

/**
 * Pure state-machine decision for a lock-then-complete idempotency document:
 *
 *   • doc absent                                   → 'fresh'
 *   • status === 'done'                            → 'duplicate' (with stored data)
 *   • status === 'in_progress' && 0 < age < stale  → 'in-flight'
 *   • status === 'in_progress' && stale/no lockTs  → 'stale-steal'
 *   • any other unknown status (defensive)         → 'fresh' (better to retry
 *     once than to wedge permanently on a malformed/legacy status value)
 */
export function decideLockBranch({
  snap,
  nowMs,
  staleAfterMs,
}: DecideLockBranchArgs): LockDecision {
  if (!snap.exists) {
    return { kind: 'fresh' };
  }

  const data = snap.data() ?? {};
  if (data.status === 'done') {
    return { kind: 'duplicate', data };
  }

  if (data.status === 'in_progress') {
    const lockedAtMs = typeof data.lockedAtMs === 'number' ? data.lockedAtMs : 0;
    const ageMs = nowMs - lockedAtMs;
    if (lockedAtMs > 0 && ageMs < staleAfterMs) {
      // Another worker holds a fresh lock; caller should suppress redelivery
      // and let the staleness window grant a retry if that worker dies.
      return { kind: 'in-flight' };
    }
    // lockedAtMs missing/zero OR ageMs >= staleAfterMs → steal.
    return { kind: 'stale-steal' };
  }

  // Any other status value (defensive: unknown shape) → fall through to a
  // fresh-style overwrite. Better to retry once than to wedge.
  return { kind: 'fresh' };
}

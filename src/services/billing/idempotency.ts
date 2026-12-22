import { getFirestore } from 'firebase-admin/firestore';
// Praeventio Guard — withIdempotency() lock-then-complete helper.
//
// Background: two billing endpoints (Google Play RTDN webhook,
// Webpay return URL) both implemented the same Firestore-backed
// idempotency dance inline. Each one followed exactly the same shape:
//
//   1. read `${collection}/${key}` once.
//   2. if doc exists with status='done' → skip work, replay outcome.
//   3. if doc exists with status='in_progress' AND lockedAt < N min ago →
//      another worker is in-flight; caller short-circuits with a 200/redirect.
//   4. if doc exists with status='in_progress' AND lockedAt is stale → steal.
//   5. otherwise (absent, or stale steal) write `{status:'in_progress', lockedAtMs}`,
//      run work(), then update to `{status:'done', result, completedAtMs}`.
//   6. on exception INSIDE work(): leave doc as 'in_progress' so the
//      staleness window allows a future redelivery to retry.
//
// This file factors that into a single helper. The Webpay branch keeps
// its own typed wrappers (`acquireWebpayIdempotencyLock` /
// `finalizeWebpayIdempotencyLock` in webpayAdapter.ts) because those need
// to expose the captured outcome+invoiceId for replay-redirect — that
// state-replay shape is too domain-specific to fold in here without
// muddying the generic contract. RTDN, the new Webhook handler, and any
// future at-least-once consumer go through this helper directly.
//
// Edge cases pinned by the unit tests:
//   • doc absent                                 → fresh-success
//   • doc 'done'                                 → duplicate (replay)
//   • doc 'in_progress' fresh                    → in-flight (no-op)
//   • doc 'in_progress' stale                    → stale-retry (steal lock)
//   • doc 'in_progress' with no lockedAtMs at all → treated as stale
//   • work() throws                              → leave 'in_progress', rethrow
//   • concurrent first/second caller            → second sees fresh in-flight
//
// Audit-2026-12-16 (P1 Billing): lock acquisition now runs inside a single
// Firestore transaction (`db.runTransaction`) so two concurrent workers
// probing an absent or stale doc cannot both observe "free" and double-run
// `work()` (which in billing risks double-charging or duplicate DTE issue).
// Finalization remains best-effort outside the transaction without changing
// the public API.

/**
 * The kind of outcome callers branch on.
 *
 *   - `fresh-success` — first time we've seen this key; work ran and
 *     succeeded. Caller should respond 2xx.
 *   - `duplicate`     — a prior run already completed this key. Caller
 *     should respond 2xx (and may use `previousResult` to replay any
 *     captured response shape, e.g. a stored redirect URL).
 *   - `in-flight`     — another worker holds a fresh lock. Caller should
 *     respond 2xx to suppress redelivery; the staleness window will
 *     allow a retry if that worker dies.
 *   - `stale-retry`   — we stole an expired lock and successfully
 *     completed the work. Caller should respond 2xx.
 *
 * `T` is whatever the work function returns. We keep `previousResult`
 * as `unknown` because Firestore round-trips lose some type info
 * (Timestamp → object) and forcing callers to re-validate is safer than
 * pretending the cast is sound.
 */
export type IdempotencyOutcome<T> =
  | { kind: 'fresh-success'; result: T }
  | { kind: 'duplicate'; previousResult: unknown }
  | { kind: 'in-flight' }
  | { kind: 'stale-retry'; result: T };

export interface IdempotencyOptions {
  /** Firestore collection — e.g. 'processed_pubsub' or 'processed_webpay'. */
  collection: string;
  /** Per-message key — e.g. RTDN messageId or Webpay token_ws. */
  key: string;
  /**
   * After this many ms have elapsed since lockedAtMs, an existing
   * 'in_progress' lock is considered stale and may be stolen.
   * Defaults to 5 minutes (matches Pub/Sub ack-deadline guidance).
   */
  staleAfterMs?: number;
  /** Injected clock for tests. Defaults to `() => new Date()`. */
  now?: () => Date;
}

/**
 * Default stale-lock window. Exposed so tests and callers can refer to
 * the same constant rather than hardcoding "5 minutes" in three places.
 */
export const IDEMPOTENCY_DEFAULT_STALE_MS = 5 * 60 * 1000;

/**
 * Minimal doc snapshot returned by `ref.get()` and `tx.get(ref)`.
 */
export interface MinimalDocSnapshot {
  exists: boolean;
  data(): Record<string, any> | undefined;
}

/**
 * Minimal doc reference shape accepted by `withIdempotency`.
 */
export interface MinimalDocRef {
  get(): Promise<MinimalDocSnapshot>;
  set(
    data: Record<string, any>,
    options?: { merge?: boolean },
  ): Promise<unknown>;
  update(data: Record<string, any>): Promise<unknown>;
}

/**
 * Minimal Firestore transaction surface used by `withIdempotency` to
 * atomically read-and-acquire the lock. Real `FirebaseFirestore.Transaction`
 * satisfies this structurally, and vitest mocks can implement these three
 * methods without importing `firebase-admin`.
 */
export interface MinimalTransaction {
  get(ref: MinimalDocRef): Promise<MinimalDocSnapshot>;
  set(
    ref: MinimalDocRef,
    data: Record<string, any>,
    options?: { merge?: boolean },
  ): unknown;
  create?(ref: MinimalDocRef, data: Record<string, any>): unknown;
  update?(ref: MinimalDocRef, data: Record<string, any>): unknown;
}

/**
 * Minimal Firestore shape used by `withIdempotency`. We accept any object
 * with `.collection(name).doc(key).get()/.set()/.update()` and
 * `.runTransaction(fn)` so callers can pass either:
 *
 *   • the real `getFirestore()` instance (always provides `runTransaction`), or
 *   • a vitest mock (see idempotency.test.ts).
 *
 * `runTransaction` is optional in the type only for backward compatibility
 * with legacy unit-test fakes; whenever present (all production callers),
 * lock acquisition runs atomically inside `db.runTransaction`.
 *
 * We intentionally do NOT import `firebase-admin` at module load — that
 * keeps this file unit-testable without spinning up the SDK.
 */
export interface MinimalFirestore {
  collection(name: string): {
    doc(key: string): MinimalDocRef;
  };
  runTransaction?<T>(
    updateFunction: (tx: MinimalTransaction) => Promise<T>,
  ): Promise<T>;
}

type AcquireDecision =
  | { kind: 'duplicate'; previousResult: unknown }
  | { kind: 'in-flight' }
  | { kind: 'acquired'; mode: 'fresh' | 'stale-steal' };

/**
 * Lock-then-complete idempotency wrapper. See file-level comment block
 * for the full state machine. Behavior contract:
 *
 *   • work() runs at most ONCE per (collection, key) per
 *     staleAfterMs window across concurrent invocations.
 *   • If work() throws, the exception propagates and the lock doc
 *     stays in 'in_progress' — staleness window grants the next
 *     redelivery a fresh attempt.
 *   • If work() succeeds, we best-effort update the doc to 'done' with
 *     `result` captured for future duplicate detection.
 *   • A best-effort failure to mark 'done' (transient Firestore blip)
 *     is intentionally swallowed — the work succeeded, and the worst
 *     case is one duplicate run after the staleness window. The caller
 *     should still see `fresh-success`/`stale-retry` for that run.
 *
 * Concurrent acquire guarantee (Audit-2026-12-16): the probe-and-lock step
 * executes inside `db.runTransaction`, so concurrent callers racing on an
 * absent or stale key serialize at Firestore — exactly one winner acquires
 * the lock and runs `work()`, while the loser observes `in-flight` (or
 * `duplicate` if the winner already finished).
 */
export async function withIdempotency<T>(
  db: MinimalFirestore,
  options: IdempotencyOptions,
  work: () => Promise<T>,
): Promise<IdempotencyOutcome<T>> {
  const staleAfterMs = options.staleAfterMs ?? IDEMPOTENCY_DEFAULT_STALE_MS;
  const now = options.now ?? (() => new Date());
  const ref = db.collection(options.collection).doc(options.key);

  const acquire = async (tx: MinimalTransaction): Promise<AcquireDecision> => {
    // Step 1: probe the doc inside the transaction and decide which branch we're in.
    const snap = await tx.get(ref);
    let mode: 'fresh' | 'stale-steal' = 'fresh';
    if (snap.exists) {
      const data = snap.data() ?? {};
      if (data.status === 'done') {
        return { kind: 'duplicate', previousResult: data.result };
      }
      if (data.status === 'in_progress') {
        const lockedAtMs = typeof data.lockedAtMs === 'number' ? data.lockedAtMs : 0;
        const ageMs = now().getTime() - lockedAtMs;
        if (lockedAtMs > 0 && ageMs < staleAfterMs) {
          // Another worker is in-flight; caller will respond 200/redirect
          // and let the staleness window grant a retry if that worker dies.
          return { kind: 'in-flight' };
        }
        // lockedAtMs missing OR ageMs >= staleAfterMs → steal.
        mode = 'stale-steal';
      }
      // Any other status value (defensive: unknown shape) → fall through
      // to a fresh-style overwrite. Better to retry once than to wedge.
    }

    // Step 2: atomically write the in_progress lock within the same transaction.
    // We use `set({merge:true})` so existing audit fields (if a prior crashed
    // run wrote them) are preserved; only status + lockedAtMs are guaranteed to update.
    const lockedAtMs = now().getTime();
    const expiresAt = new Date(lockedAtMs + 7 * 24 * 60 * 60 * 1000);
    await tx.set(
      ref,
      {
        status: 'in_progress',
        lockedAtMs,
        receivedAtMs: lockedAtMs,
        expiresAt, // hint for Firestore TTL policy (configure in console)
      },
      { merge: true },
    );

    return { kind: 'acquired', mode };
  };

  // Run lock acquisition inside a Firestore transaction whenever supported
  // (always true for real getFirestore() and transactional test fakes).
  const decision: AcquireDecision =
    typeof db.runTransaction === 'function'
      ? await db.runTransaction((tx) => acquire(tx))
      : await acquire({
          get: (target) => target.get(),
          set: (target, data, opts) => target.set(data, opts),
          update: (target, data) => target.update(data),
        });

  if (decision.kind === 'duplicate') {
    return { kind: 'duplicate', previousResult: decision.previousResult };
  }
  if (decision.kind === 'in-flight') {
    return { kind: 'in-flight' };
  }

  // Step 3: run the work. If it throws, do NOT update the doc — leaving
  // it as 'in_progress' lets the staleness window grant a future
  // redelivery a fresh attempt.
  const result = await work();

  // Step 4: best-effort finalize. We never throw from here even if the
  // update fails — the work is done, and a duplicate run after the
  // staleness window is acceptable per the contract above.
  try {
    await ref.update({
      status: 'done',
      result,
      completedAtMs: now().getTime(),
    });
  } catch {
    // Swallow. See contract note above.
  }

  return decision.mode === 'stale-steal'
    ? { kind: 'stale-retry', result }
    : { kind: 'fresh-success', result };
}

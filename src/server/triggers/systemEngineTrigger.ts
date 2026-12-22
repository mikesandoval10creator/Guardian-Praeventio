// SystemEngine — Server-side trigger.
//
// Listens to every `system_events` subcollection (collectionGroup — today
// `projects/{pid}/system_events` after the A4 re-scope) via Firestore Admin
// onSnapshot.
//
// Audit-2026-12-15 (P1):
//   - Replaces `forEach(async)` with a serialized promise chain (`for..of` + `await`)
//     so batches run in deterministic order without unhandled rejections.
//   - Moves `seenEventIds` inside `setupSystemEngineTrigger` (per-invocation dedup).
//   - Acquires a cross-replica atomic claim via `backgroundTriggerClaim`
//     (`system_event_claims/{eventId}` with `tx.create`) before invoking `onEvent`,
//     completing on success and releasing on error so retries can reprocess.

import { randomUUID } from 'node:crypto';
import { logger } from '../../utils/logger.js';
import { isSystemEvent, type SystemEvent } from '../../services/systemEngine/eventTypes.js';
import {
  claimBackgroundWork,
  completeBackgroundWork,
  releaseBackgroundWork,
  type BackgroundClaimFields,
} from './backgroundTriggerClaim.js';

import { FieldValue } from 'firebase-admin/firestore';
import type { Firestore } from 'firebase-admin/firestore';

export interface SystemEngineTriggerDeps {
  db: Firestore;
  /**
   * Optional server-side hook. Invoked once per new event. Throwing here
   * does NOT stop the listener — errors are logged, the claim is released for
   * retry, and subsequent events continue processing.
   */
  onEvent?: (event: SystemEvent) => Promise<void> | void;
  /** Optional clock override for deterministic lease tests. */
  nowMs?: () => number;
  /** Optional claim token generator for deterministic tests. */
  createClaimToken?: () => string;
  /** Optional lease duration override (default 2 minutes). */
  leaseMs?: number;
}

export interface SystemEngineTriggerHandle {
  unsubscribe: () => void;
}

const DEFAULT_EVENT_LEASE_MS = 2 * 60 * 1000;
const SEEN_CAP = 5000;
const SEEN_TARGET_AFTER_EVICT = 4000;
const SYSTEM_EVENT_CLAIMS_COLLECTION = 'system_event_claims';

const SYSTEM_EVENT_CLAIM_FIELDS: BackgroundClaimFields = {
  completedAt: '_systemEventProcessedAt',
  leaseUntilMs: '_systemEventLeaseUntilMs',
  claimToken: '_systemEventClaimToken',
  attempts: '_systemEventAttempts',
};

/**
 * Phase 1 server-side hook (AUDIT-2026-06 B19): persist ONE audit_logs row
 * per system event. Doc id is derived from the event id, so replays across
 * replicas / reconnects collapse onto the same row (idempotent).
 */
export function makeSystemEventAuditor(
  db: Firestore,
  serverTimestamp: () => unknown,
): (event: SystemEvent) => Promise<void> {
  return async (event: SystemEvent): Promise<void> => {
    await db
      .collection('audit_logs')
      .doc(`sysevent_${event.id}`)
      .set({
        action: `system_event_${event.type}`,
        module: 'systemEngine',
        userId: event.actorUid ?? 'system',
        tenantId: event.tenantId,
        projectId: event.projectId ?? null,
        eventId: event.id,
        idempotencyKey: event.idempotencyKey,
        eventTs: event.ts,
        timestamp: serverTimestamp(),
      });
  };
}

interface SnapshotChangeLike {
  type: string;
  doc: {
    id: string;
    ref?: unknown;
    data: () => unknown;
  };
}

export function setupSystemEngineTrigger(
  deps: SystemEngineTriggerDeps,
): SystemEngineTriggerHandle {
  const { db, onEvent } = deps;
  const nowMs = deps.nowMs ?? Date.now;
  const createClaimToken = deps.createClaimToken ?? randomUUID;
  const leaseMs = deps.leaseMs ?? DEFAULT_EVENT_LEASE_MS;

  // Per-invocation dedup cache (isolated across setupSystemEngineTrigger calls).
  const seenEventIds = new Set<string>();
  // Serialized in-flight batch chain (prevents concurrent bursts & unhandled rejections).
  let chain: Promise<void> = Promise.resolve();
  let unsub: () => void = () => {};
  let isInitialLoad = true;

  const transactionalDb = db as unknown as Parameters<
    typeof claimBackgroundWork
  >[0]['db'];

  const processBatch = async (changes: SnapshotChangeLike[]): Promise<void> => {
    for (const change of changes) {
      if (change.type !== 'added') continue;
      const data = change.doc.data();
      if (!isSystemEvent(data)) {
        logger.warn('systemEngineTrigger: rejected malformed event', {
          docId: change.doc.id,
        });
        continue;
      }
      if (seenEventIds.has(data.id)) continue;
      seenEventIds.add(data.id);
      // Cap the per-invocation dedup set by count (> 5000 → evict oldest to 4000).
      if (seenEventIds.size > SEEN_CAP) {
        const toEvict = seenEventIds.size - SEEN_TARGET_AFTER_EVICT;
        let i = 0;
        for (const id of seenEventIds) {
          if (i++ >= toEvict) break;
          seenEventIds.delete(id);
        }
      }

      if (!onEvent) continue;

      const docRef = change.doc.ref;
      const canUseClaim =
        typeof db.runTransaction === 'function' &&
        typeof db.collection === 'function' &&
        Boolean(docRef);

      let claimToken: string | null = null;
      let claimRef: unknown = null;

      if (canUseClaim) {
        try {
          const token = createClaimToken();
          claimRef = db
            .collection(SYSTEM_EVENT_CLAIMS_COLLECTION)
            .doc(data.id);
          const claim = await claimBackgroundWork({
            db: transactionalDb,
            ref: docRef,
            claimRef,
            fields: SYSTEM_EVENT_CLAIM_FIELDS,
            nowMs: nowMs(),
            leaseMs,
            token,
          });
          if (claim.kind === 'completed') {
            continue;
          }
          if (claim.kind === 'leased') {
            // Another replica holds the live lease — remove from local set so
            // a later retry can reclaim if that replica fails.
            seenEventIds.delete(data.id);
            continue;
          }
          claimToken = claim.token;
        } catch (claimErr) {
          seenEventIds.delete(data.id);
          logger.warn('systemEngineTrigger: claim failed', {
            err: String(claimErr),
            eventType: data.type,
            eventId: data.id,
          });
          continue;
        }
      }

      try {
        await onEvent(data);
        if (canUseClaim && claimToken && claimRef) {
          await completeBackgroundWork({
            db: transactionalDb,
            ref: docRef,
            claimRef,
            fields: SYSTEM_EVENT_CLAIM_FIELDS,
            token: claimToken,
            completionPatch: {
              [SYSTEM_EVENT_CLAIM_FIELDS.completedAt]:
                FieldValue.serverTimestamp(),
            },
          });
        }
      } catch (err) {
        seenEventIds.delete(data.id);
        if (canUseClaim && claimToken && claimRef) {
          try {
            await releaseBackgroundWork({
              db: transactionalDb,
              ref: docRef,
              claimRef,
              fields: SYSTEM_EVENT_CLAIM_FIELDS,
              token: claimToken,
              failurePatch: {
                _systemEventLastError:
                  err instanceof Error ? err.message : String(err),
              },
            });
          } catch (releaseErr) {
            logger.warn('systemEngineTrigger: claim release failed', {
              err: String(releaseErr),
              eventId: data.id,
            });
          }
        }
        logger.warn('systemEngineTrigger: onEvent threw', {
          err: String(err),
          eventType: data.type,
          eventId: data.id,
        });
      }
    }
  };

  try {
    unsub = db.collectionGroup('system_events').onSnapshot(
      (snapshot) => {
        if (isInitialLoad) {
          isInitialLoad = false;
          return;
        }

        const batch = snapshot
          .docChanges()
          .filter((c) => c.type === 'added') as unknown as SnapshotChangeLike[];
        if (batch.length === 0) return;

        chain = chain
          .then(() => processBatch(batch))
          .catch((err) => {
            logger.warn('systemEngineTrigger: batch processing error', {
              err: String(err),
            });
          });
      },
      (err) => {
        logger.warn('systemEngineTrigger: snapshot error', { err: String(err) });
      },
    );
  } catch (err) {
    logger.warn('systemEngineTrigger: setup failed', { err: String(err) });
  }

  return {
    unsubscribe: () => {
      try {
        unsub();
      } catch (err) {
        logger.warn('systemEngineTrigger: unsubscribe failed', { err: String(err) });
      }
    },
  };
}

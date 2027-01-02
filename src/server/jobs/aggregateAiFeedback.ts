// SPDX-License-Identifier: MIT
//
// Sprint 32 Bucket UU — Weekly RLHF feedback aggregation cron.
//
// Reads `ai_feedback/{tenantId}/items` for the last 7 days, groups votes
// by tenant + domain, and writes a per-tenant summary at
// `ai_feedback_summaries/{week}/tenants/{tenantId}`.
//
// Designed to run from Cloud Scheduler weekly (Sunday 03:00 UTC) and is
// idempotent: re-running for the same week overwrites the same summary
// with the same counts modulo new items that arrived since the last run.
//
// The pure aggregation kernel lives in `routes/aiFeedback.ts`
// (`aggregateFeedbackItems`) so this job and the route share the same
// shape contract.

import { createHash } from 'node:crypto';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import {
  aggregateFeedbackItems,
  isoWeek,
  redactPII,
  type FeedbackItem,
  type FeedbackSummary,
} from '../routes/aiFeedback.js';
import { tracedAsync } from '../../services/observability/tracing.js';

export const EVAL_CANDIDATES_COLLECTION = 'eval_candidates';

export interface EvalCandidateRecord {
  candidateId: string;
  week: string;
  domain: string | null;
  anonymizedRationale: string | null;
  source: 'ai_feedback_downvote';
  status: 'pending_review';
  promotedAt: string;
}

/**
 * Pure flywheel helper (AgentOS A5): promotes anonymized `down` votes into
 * candidate regression eval records BEFORE the 7-day TTL expires raw feedback.
 * Drops `tenantId`, `uid`, and redacts RUT/email/phone from rationales.
 */
export function extractEvalCandidatesFromFeedback(
  items: ReadonlyArray<FeedbackItem>,
  opts: { tenantId: string; week: string; promotedAtIso: string },
): EvalCandidateRecord[] {
  const candidates: EvalCandidateRecord[] = [];
  for (const item of items) {
    if (item.vote !== 'down') continue;
    const digest = createHash('sha256')
      .update(`${opts.tenantId}::${item.messageId}`)
      .digest('hex')
      .slice(0, 16);
    const anonymizedRationale =
      item.rationale && item.rationale.trim().length > 0
        ? redactPII(item.rationale).text
        : null;
    candidates.push({
      candidateId: `cand-${opts.week}-${digest}`,
      week: opts.week,
      domain: item.domain ?? null,
      anonymizedRationale,
      source: 'ai_feedback_downvote',
      status: 'pending_review',
      promotedAt: opts.promotedAtIso,
    });
  }
  return candidates;
}

type FirestoreFactory = () => Firestore;

export interface AggregateOptions {
  getDb?: FirestoreFactory;
  /** Override of "now" for tests / replays. Default `new Date()`. */
  now?: () => Date;
  /** Look-back window in days. Default 7. */
  lookbackDays?: number;
}

export interface AggregateResult {
  tenantsProcessed: number;
  summariesWritten: number;
  totalItems: number;
  evalCandidatesPromoted: number;
  week: string;
  summaries: FeedbackSummary[];
}

/**
 * Walk every `ai_feedback/{tenantId}` doc, gather items in the rolling
 * window, compute the per-tenant summary, and persist it. Returns the
 * summary set for observability + the cron's HTTP wrapper.
 */
export async function aggregateAiFeedback(
  opts: AggregateOptions = {},
): Promise<AggregateResult> {
  return tracedAsync(
    'job.aggregate_ai_feedback',
    { lookbackDays: opts.lookbackDays ?? 7 },
    () => aggregateAiFeedbackInner(opts),
  );
}

async function aggregateAiFeedbackInner(
  opts: AggregateOptions = {},
): Promise<AggregateResult> {
  const db = opts.getDb
    ? opts.getDb()
    : getFirestore();
  const now = (opts.now ?? (() => new Date()))();
  const lookbackDays = opts.lookbackDays ?? 7;
  const cutoffMs = now.getTime() - lookbackDays * 24 * 60 * 60 * 1000;
  const week = isoWeek(now);

  // Get tenants. We list the parent collection's docs; each tenant doc is
  // empty by design — items live in the `items` sub-collection. Firestore
  // returns the parent doc IDs even when the parent doc is empty as long
  // as the sub-collection has at least one doc.
  const tenantsSnap = await db.collection('ai_feedback').listDocuments();

  let summariesWritten = 0;
  let totalItems = 0;
  let evalCandidatesPromoted = 0;
  const summaries: FeedbackSummary[] = [];
  const promotedAtIso = now.toISOString();

  for (const tenantRef of tenantsSnap) {
    const tenantId = tenantRef.id;
    const itemsSnap = await db
      .collection('ai_feedback')
      .doc(tenantId)
      .collection('items')
      .where('createdAt', '>=', cutoffMs)
      .get();

    const items: FeedbackItem[] = itemsSnap.docs.map((d) => {
      const data = d.data() as Record<string, unknown>;
      return {
        messageId: String(data.messageId ?? d.id),
        vote: (data.vote === 'up' || data.vote === 'down' ? data.vote : 'up') as 'up' | 'down',
        rationale: typeof data.rationale === 'string' ? data.rationale : null,
        domain: typeof data.domain === 'string' ? data.domain : null,
        createdAtMs: typeof data.createdAt === 'number' ? data.createdAt : 0,
        sessionLengthMs:
          typeof data.sessionLengthMs === 'number' ? data.sessionLengthMs : undefined,
      };
    });

    if (items.length === 0) continue;
    totalItems += items.length;

    const summary = aggregateFeedbackItems(items, { tenantId, week });
    summaries.push(summary);

    await db
      .collection('ai_feedback_summaries')
      .doc(week)
      .collection('tenants')
      .doc(tenantId)
      .set({ ...summary, generatedAt: promotedAtIso }, { merge: true });
    summariesWritten += 1;

    // AgentOS A5 flywheel: promote anonymized `down` votes before 7-day TTL.
    const candidates = extractEvalCandidatesFromFeedback(items, {
      tenantId,
      week,
      promotedAtIso,
    });
    for (const candidate of candidates) {
      await db
        .collection(EVAL_CANDIDATES_COLLECTION)
        .doc(candidate.candidateId)
        .set(candidate, { merge: true });
      evalCandidatesPromoted += 1;
    }
  }

  return {
    tenantsProcessed: tenantsSnap.length,
    summariesWritten,
    totalItems,
    evalCandidatesPromoted,
    week,
    summaries,
  };
}

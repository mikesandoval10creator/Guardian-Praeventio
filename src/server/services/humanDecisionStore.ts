// SPDX-License-Identifier: MIT
// AgentOS A2 — Server-write-only human decision store for blacklisted AI
// actions (work_approval, medical_triage, emergency_response).
//
// Security invariant:
//   - Clients and agents must NEVER be able to fabricate `{ followed: true }`
//     in a request body to bypass `assertHumanGatedAction`.
//   - Only an authenticated human caller (non-agent) can record a decision via
//     the server route, minting an opaque `decisionId` with TTL.
//   - Consuming a `decisionId` happens atomically inside a Firestore
//     transaction and marks `usedAt` (single-use — prevents replay).
//   - `ai_human_decisions` is client-denied by `firestore.rules` default deny.

import { randomBytes } from 'node:crypto';
import type { Request } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import {
  assertHumanGatedAction,
  type AiResponseKind,
} from '../../services/aiQuality/aiAuditLog.js';

export const HUMAN_DECISIONS_COLLECTION = 'ai_human_decisions';
export const DEFAULT_HUMAN_DECISION_TTL_MS = 15 * 60 * 1000;

export interface ServerHumanDecisionRecord {
  id: string;
  projectId: string;
  kind: AiResponseKind;
  entryId: string;
  decidedByUid: string;
  decidedByRole: string | null;
  followed: boolean;
  overrideReason?: string;
  decidedAt: string;
  expiresAtMs: number;
  usedAt: string | null;
  consumedByUid: string | null;
}

export type HumanDecisionErrorCode =
  | 'human_decision_verification_required'
  | 'human_decision_not_found'
  | 'human_decision_project_mismatch'
  | 'human_decision_kind_mismatch'
  | 'human_decision_already_used'
  | 'human_decision_expired'
  | 'agent_cannot_record_human_decision';

export class HumanDecisionError extends Error {
  constructor(
    public readonly code: HumanDecisionErrorCode,
    public readonly httpStatus: number,
    message: string,
  ) {
    super(message);
    this.name = 'HumanDecisionError';
  }
}

/**
 * Returns true if the request originated from an agent key / B2D key /
 * agent-flagged token rather than a direct human session.
 */
export function isAgentCaller(req: Request): boolean {
  const user = req.user as (Record<string, unknown> | undefined);
  if (user) {
    if (user.isAgent === true || user.tokenType === 'agent') return true;
    if (typeof user.agentKeyId === 'string' && user.agentKeyId.length > 0) return true;
  }
  const reqWithAgent = req as Request & { agentKey?: unknown };
  if (reqWithAgent.agentKey) return true;

  const getHeader = (name: string): string =>
    typeof req.header === 'function' ? (req.header(name) ?? '').trim() : '';

  if (getHeader('x-agent-key').length > 0) return true;
  const auth = getHeader('authorization');
  if (auth.startsWith('Bearer agk_') || auth.startsWith('Bearer pk_')) return true;

  return false;
}

export async function recordServerHumanDecision(
  db: Firestore,
  input: {
    projectId: string;
    kind: AiResponseKind;
    entryId: string;
    decidedByUid: string;
    decidedByRole: string | null;
    followed: boolean;
    overrideReason?: string;
    ttlMs?: number;
    nowMs?: number;
  },
): Promise<{ decisionId: string; expiresAt: string; record: ServerHumanDecisionRecord }> {
  const nowMs = input.nowMs ?? Date.now();
  const ttlMs = input.ttlMs ?? DEFAULT_HUMAN_DECISION_TTL_MS;
  const expiresAtMs = nowMs + ttlMs;
  const decisionId = `hd-${randomBytes(12).toString('hex')}`;

  const record: ServerHumanDecisionRecord = {
    id: decisionId,
    projectId: input.projectId,
    kind: input.kind,
    entryId: input.entryId,
    decidedByUid: input.decidedByUid,
    decidedByRole: input.decidedByRole,
    followed: input.followed,
    ...(input.overrideReason !== undefined ? { overrideReason: input.overrideReason } : {}),
    decidedAt: new Date(nowMs).toISOString(),
    expiresAtMs,
    usedAt: null,
    consumedByUid: null,
  };

  await db.collection(HUMAN_DECISIONS_COLLECTION).doc(decisionId).set(record);
  return {
    decisionId,
    expiresAt: new Date(expiresAtMs).toISOString(),
    record,
  };
}

export async function consumeServerHumanDecision(
  db: Firestore,
  input: {
    decisionId: string | undefined;
    projectId: string;
    kind: AiResponseKind;
    consumerUid: string;
    nowMs?: number;
  },
): Promise<{ decisionId: string; decidedByUid: string; decidedAt: string }> {
  if (!input.decisionId || typeof input.decisionId !== 'string') {
    throw new HumanDecisionError(
      'human_decision_verification_required',
      400,
      `BLACKLISTED action "${input.kind}" requires a server-verified decisionId.`,
    );
  }

  const nowMs = input.nowMs ?? Date.now();
  const docRef = db.collection(HUMAN_DECISIONS_COLLECTION).doc(input.decisionId);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef);
    if (!snap.exists) {
      throw new HumanDecisionError(
        'human_decision_not_found',
        400,
        'Human decision record not found.',
      );
    }

    const data = snap.data() as ServerHumanDecisionRecord;
    if (data.projectId !== input.projectId) {
      throw new HumanDecisionError(
        'human_decision_project_mismatch',
        403,
        'Human decision does not belong to this project.',
      );
    }
    if (data.kind !== input.kind) {
      throw new HumanDecisionError(
        'human_decision_kind_mismatch',
        400,
        'Human decision kind does not match the requested action.',
      );
    }
    if (data.usedAt !== null && data.usedAt !== undefined) {
      throw new HumanDecisionError(
        'human_decision_already_used',
        409,
        'Human decision has already been consumed.',
      );
    }
    if (typeof data.expiresAtMs !== 'number' || nowMs > data.expiresAtMs) {
      throw new HumanDecisionError(
        'human_decision_expired',
        400,
        'Human decision has expired.',
      );
    }

    assertHumanGatedAction(input.kind, {
      followed: data.followed,
      decidedAt: data.decidedAt,
      overrideReason: data.overrideReason,
    });

    tx.update(docRef, {
      usedAt: new Date(nowMs).toISOString(),
      consumedByUid: input.consumerUid,
    });

    return {
      decisionId: data.id,
      decidedByUid: data.decidedByUid,
      decidedAt: data.decidedAt,
    };
  });
}

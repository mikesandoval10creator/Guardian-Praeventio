// SPDX-License-Identifier: MIT
// AgentOS A1 — Per-agent identity, rate/daily budget enforcement, and
// deduplicated owner alerts (in-app + Resend email).
//
// Why separate from tenant quotaTracker:
//   - A runaway agent in a loop must be cut off by its own `agent_keys/{id}`
//     ceiling (dailyRequestCap, dailyCostUsdCap, ratePerMin) WITHOUT locking
//     out the human `ownerUid` or exhausting the whole tenant's quota.
//   - Alerts at 80% and 100% utilization are claimed atomically in
//     `quota_alerts/{agentKeyId}__{date}__{threshold}` so each threshold fires
//     at most ONCE per day per agent.
//
// Security boundary:
//   - Plaintext `agk_*` keys are returned ONCE on creation and NEVER stored in
//     Firestore (only scrypt KDF `keyHash` + 12-char `keyPrefix`).
//   - `agent_keys`, `agent_quota_usage`, `agent_rate_windows`, and
//     `quota_alerts` are client-denied by `firestore.rules` default deny.

import { scryptSync, randomBytes } from 'node:crypto';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { EmailService } from '../email/resendService.js';
import { logger } from '../../utils/logger.js';

export const AGENT_KEYS_COLLECTION = 'agent_keys';
export const AGENT_QUOTA_COLLECTION = 'agent_quota_usage';
export const AGENT_RATE_COLLECTION = 'agent_rate_windows';
export const QUOTA_ALERTS_COLLECTION = 'quota_alerts';

export const DEFAULT_AGENT_DAILY_REQUEST_CAP = 200;
export const DEFAULT_AGENT_DAILY_COST_USD_CAP = 10;
export const DEFAULT_AGENT_RATE_PER_MIN = 20;

const IDEMPOTENCY_SUBCOLLECTION = 'idempotency';

export type AgentKeyStatus = 'active' | 'paused';
export type QuotaAlertThreshold = 80 | 100;

export interface AgentKeyRecord {
  id: string;
  tenantId: string;
  ownerUid: string;
  ownerEmail?: string;
  keyHash: string;
  keyPrefix: string;
  scopes: string[];
  dailyRequestCap: number;
  dailyCostUsdCap: number;
  ratePerMin: number;
  status: AgentKeyStatus;
  createdAt: number;
  updatedAt: number;
  pausedAt?: number;
  pausedReason?: string;
}

export interface AgentQuotaUsage {
  agentKeyId: string;
  tenantId: string;
  date: string;
  requests: number;
  tokens: number;
  costUsd: number;
}

export type AgentQuotaDenyReason =
  | 'agent_paused'
  | 'rate_per_min_exceeded'
  | 'agent_requests_exceeded'
  | 'agent_cost_exceeded';

export interface AgentQuotaCheck {
  allowed: boolean;
  usage: AgentQuotaUsage;
  dailyRequestCap: number;
  dailyCostUsdCap: number;
  ratePerMin: number;
  minuteHits: number;
  reason?: AgentQuotaDenyReason;
}

export interface QuotaAlertDispatchResult {
  dispatched: boolean;
  alreadySent: boolean;
  threshold: QuotaAlertThreshold;
  emailSent?: boolean;
}

function todayUtc(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function agentQuotaDocId(agentKeyId: string, date: string): string {
  return `${agentKeyId}__${date}`;
}

function agentRateDocId(agentKeyId: string, minuteBucket: number): string {
  return `${agentKeyId}__${minuteBucket}`;
}

function quotaAlertDocId(
  agentKeyId: string,
  date: string,
  threshold: QuotaAlertThreshold,
): string {
  return `${agentKeyId}__${date}__${threshold}`;
}

function emptyAgentUsage(
  agentKeyId: string,
  tenantId: string,
  date: string,
): AgentQuotaUsage {
  return {
    agentKeyId,
    tenantId,
    date,
    requests: 0,
    tokens: 0,
    costUsd: 0,
  };
}

function agentKeySalt(): string {
  const fromEnv = process.env.AGENT_KEY_SALT ?? process.env.B2D_API_KEY_SALT;
  if (fromEnv && fromEnv.length >= 16) return fromEnv;
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'AGENT_KEY_SALT (or B2D_API_KEY_SALT, min 16 chars) is required in production.',
    );
  }
  return 'praeventio-agent-default-salt';
}

export function hashAgentKey(rawKey: string): string {
  return scryptSync(rawKey, agentKeySalt(), 32).toString('hex');
}

function generateRawAgentKey(env: 'live' | 'test'): string {
  const entropy = randomBytes(12).toString('hex');
  return `agk_${env}_${entropy}`;
}

function generateAgentKeyId(): string {
  return `agentkey-${randomBytes(8).toString('hex')}`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function createAgentKey(opts: {
  tenantId: string;
  ownerUid: string;
  ownerEmail?: string;
  scopes: string[];
  dailyRequestCap?: number;
  dailyCostUsdCap?: number;
  ratePerMin?: number;
  env?: 'live' | 'test';
}): Promise<{ key: string; record: AgentKeyRecord }> {
  if (!opts.tenantId || typeof opts.tenantId !== 'string') {
    throw new TypeError('createAgentKey: tenantId required');
  }
  if (!opts.ownerUid || typeof opts.ownerUid !== 'string') {
    throw new TypeError('createAgentKey: ownerUid required');
  }
  if (!Array.isArray(opts.scopes) || opts.scopes.length === 0) {
    throw new TypeError('createAgentKey: at least one scope required');
  }

  const dailyRequestCap = opts.dailyRequestCap ?? DEFAULT_AGENT_DAILY_REQUEST_CAP;
  const dailyCostUsdCap = opts.dailyCostUsdCap ?? DEFAULT_AGENT_DAILY_COST_USD_CAP;
  const ratePerMin = opts.ratePerMin ?? DEFAULT_AGENT_RATE_PER_MIN;

  if (!Number.isFinite(dailyRequestCap) || dailyRequestCap <= 0) {
    throw new RangeError('createAgentKey: dailyRequestCap must be finite > 0');
  }
  if (!Number.isFinite(dailyCostUsdCap) || dailyCostUsdCap <= 0) {
    throw new RangeError('createAgentKey: dailyCostUsdCap must be finite > 0');
  }
  if (!Number.isFinite(ratePerMin) || ratePerMin <= 0) {
    throw new RangeError('createAgentKey: ratePerMin must be finite > 0');
  }

  const env = opts.env ?? (process.env.NODE_ENV === 'production' ? 'live' : 'test');
  const rawKey = generateRawAgentKey(env);
  const id = generateAgentKeyId();
  const now = Date.now();

  const record: AgentKeyRecord = {
    id,
    tenantId: opts.tenantId,
    ownerUid: opts.ownerUid,
    ...(opts.ownerEmail ? { ownerEmail: opts.ownerEmail } : {}),
    keyHash: hashAgentKey(rawKey),
    keyPrefix: rawKey.slice(0, 12),
    scopes: [...opts.scopes],
    dailyRequestCap,
    dailyCostUsdCap,
    ratePerMin,
    status: 'active',
    createdAt: now,
    updatedAt: now,
  };

  await getFirestore().collection(AGENT_KEYS_COLLECTION).doc(id).set(record);
  return { key: rawKey, record };
}

/**
 * Resolve an incoming `agk_*` key to its Firestore record.
 * Returns `null` when unknown or malformed. Preserves `status: 'paused'`
 * so callers can return 403 `agent_key_paused` instead of 401.
 */
export async function verifyAgentKey(rawKey: string): Promise<AgentKeyRecord | null> {
  if (!rawKey || typeof rawKey !== 'string' || !rawKey.startsWith('agk_')) {
    return null;
  }
  const keyHash = hashAgentKey(rawKey.trim());
  const snap = await getFirestore()
    .collection(AGENT_KEYS_COLLECTION)
    .where('keyHash', '==', keyHash)
    .limit(1)
    .get();
  if (snap.empty) return null;
  const doc = snap.docs[0];
  const data = doc.data() as AgentKeyRecord | undefined;
  if (!data) return null;
  return { ...data, id: data.id ?? doc.id };
}

export async function setAgentKeyStatus(
  keyId: string,
  status: AgentKeyStatus,
  reason?: string,
): Promise<void> {
  if (!keyId || typeof keyId !== 'string') {
    throw new TypeError('setAgentKeyStatus: keyId required');
  }
  const now = Date.now();
  const patch: Record<string, unknown> = { status, updatedAt: now };
  if (status === 'paused') {
    patch.pausedAt = now;
    if (reason) patch.pausedReason = reason;
  } else {
    patch.pausedAt = FieldValue.delete();
    patch.pausedReason = FieldValue.delete();
  }
  await getFirestore().collection(AGENT_KEYS_COLLECTION).doc(keyId).update(patch);
}

/**
 * Check whether an agent key is allowed to execute another request right now
 * (status, daily request/cost ceilings, and per-minute rate window).
 */
export async function checkAgentQuotaLimit(
  agentKey: Pick<
    AgentKeyRecord,
    'id' | 'tenantId' | 'status' | 'dailyRequestCap' | 'dailyCostUsdCap' | 'ratePerMin'
  >,
  options: { date?: string; nowMs?: number } = {},
): Promise<AgentQuotaCheck> {
  const nowMs = options.nowMs ?? Date.now();
  const date = options.date ?? todayUtc(new Date(nowMs));
  const db = getFirestore();

  const usageRef = db
    .collection(AGENT_QUOTA_COLLECTION)
    .doc(agentQuotaDocId(agentKey.id, date));
  const usageSnap = await usageRef.get();
  const usageData = usageSnap.exists
    ? (usageSnap.data() as Partial<AgentQuotaUsage>)
    : undefined;
  const usage: AgentQuotaUsage = usageData
    ? {
        agentKeyId: agentKey.id,
        tenantId: agentKey.tenantId,
        date,
        requests: usageData.requests ?? 0,
        tokens: usageData.tokens ?? 0,
        costUsd: usageData.costUsd ?? 0,
      }
    : emptyAgentUsage(agentKey.id, agentKey.tenantId, date);

  if (agentKey.status !== 'active') {
    return {
      allowed: false,
      usage,
      dailyRequestCap: agentKey.dailyRequestCap,
      dailyCostUsdCap: agentKey.dailyCostUsdCap,
      ratePerMin: agentKey.ratePerMin,
      minuteHits: 0,
      reason: 'agent_paused',
    };
  }

  if (usage.requests >= agentKey.dailyRequestCap) {
    return {
      allowed: false,
      usage,
      dailyRequestCap: agentKey.dailyRequestCap,
      dailyCostUsdCap: agentKey.dailyCostUsdCap,
      ratePerMin: agentKey.ratePerMin,
      minuteHits: 0,
      reason: 'agent_requests_exceeded',
    };
  }

  if (usage.costUsd >= agentKey.dailyCostUsdCap) {
    return {
      allowed: false,
      usage,
      dailyRequestCap: agentKey.dailyRequestCap,
      dailyCostUsdCap: agentKey.dailyCostUsdCap,
      ratePerMin: agentKey.ratePerMin,
      minuteHits: 0,
      reason: 'agent_cost_exceeded',
    };
  }

  const minuteBucket = Math.floor(nowMs / 60_000);
  const rateRef = db
    .collection(AGENT_RATE_COLLECTION)
    .doc(agentRateDocId(agentKey.id, minuteBucket));
  const rateSnap = await rateRef.get();
  const minuteHits = rateSnap.exists
    ? Number((rateSnap.data() as { hits?: number } | undefined)?.hits ?? 0)
    : 0;

  if (minuteHits >= agentKey.ratePerMin) {
    return {
      allowed: false,
      usage,
      dailyRequestCap: agentKey.dailyRequestCap,
      dailyCostUsdCap: agentKey.dailyCostUsdCap,
      ratePerMin: agentKey.ratePerMin,
      minuteHits,
      reason: 'rate_per_min_exceeded',
    };
  }

  return {
    allowed: true,
    usage,
    dailyRequestCap: agentKey.dailyRequestCap,
    dailyCostUsdCap: agentKey.dailyCostUsdCap,
    ratePerMin: agentKey.ratePerMin,
    minuteHits,
  };
}

/**
 * Atomically increment the per-minute sliding bucket for an agent key.
 */
export async function recordAgentMinuteHit(
  agentKeyId: string,
  nowMs: number = Date.now(),
): Promise<number> {
  if (!agentKeyId || typeof agentKeyId !== 'string') {
    throw new TypeError('recordAgentMinuteHit: agentKeyId required');
  }
  const db = getFirestore();
  const minuteBucket = Math.floor(nowMs / 60_000);
  const rateRef = db
    .collection(AGENT_RATE_COLLECTION)
    .doc(agentRateDocId(agentKeyId, minuteBucket));

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(rateRef);
    const prevHits = snap.exists
      ? Number((snap.data() as { hits?: number } | undefined)?.hits ?? 0)
      : 0;
    const nextHits = prevHits + 1;
    if (snap.exists) {
      tx.update(rateRef, { hits: nextHits, updatedAt: FieldValue.serverTimestamp() });
    } else {
      tx.set(rateRef, {
        agentKeyId,
        minuteBucket,
        hits: nextHits,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    return nextHits;
  });
}

/**
 * Claim and dispatch a deduplicated 80% / 100% quota alert to the agent's
 * owner (in-app notification + best-effort Resend email). Guaranteed to fire
 * at most once per `(agentKeyId, date, threshold)`.
 */
export async function dispatchAgentQuotaAlert(
  agentKey: Pick<
    AgentKeyRecord,
    'id' | 'tenantId' | 'ownerUid' | 'ownerEmail' | 'keyPrefix' | 'dailyRequestCap' | 'dailyCostUsdCap'
  >,
  usage: AgentQuotaUsage,
  threshold: QuotaAlertThreshold,
  options: { emailService?: EmailService | null } = {},
): Promise<QuotaAlertDispatchResult> {
  const db = getFirestore();
  const alertRef = db
    .collection(QUOTA_ALERTS_COLLECTION)
    .doc(quotaAlertDocId(agentKey.id, usage.date, threshold));

  const claimed = await db.runTransaction(async (tx) => {
    const snap = await tx.get(alertRef);
    if (snap.exists) return false;
    tx.set(alertRef, {
      agentKeyId: agentKey.id,
      tenantId: agentKey.tenantId,
      ownerUid: agentKey.ownerUid,
      date: usage.date,
      threshold,
      requests: usage.requests,
      costUsd: usage.costUsd,
      dailyRequestCap: agentKey.dailyRequestCap,
      dailyCostUsdCap: agentKey.dailyCostUsdCap,
      createdAt: FieldValue.serverTimestamp(),
    });
    return true;
  });

  if (!claimed) {
    return { dispatched: false, alreadySent: true, threshold };
  }

  const notifId = `agent-quota-${agentKey.id}-${usage.date}-${threshold}`;
  const isHardLimit = threshold === 100;
  const title = isHardLimit
    ? `Límite diario alcanzado por agente (${agentKey.keyPrefix})`
    : `Alerta de cuota de agente al 80% (${agentKey.keyPrefix})`;
  const body = isHardLimit
    ? `La clave de agente ${agentKey.keyPrefix} alcanzó el 100% de su cuota diaria (${usage.requests}/${agentKey.dailyRequestCap} req, USD ${usage.costUsd.toFixed(2)}/${agentKey.dailyCostUsdCap.toFixed(2)}). Las nuevas solicitudes del agente serán bloqueadas hasta mañana UTC sin afectar tu cuenta humana.`
    : `La clave de agente ${agentKey.keyPrefix} superó el 80% de su cuota diaria (${usage.requests}/${agentKey.dailyRequestCap} req, USD ${usage.costUsd.toFixed(2)}/${agentKey.dailyCostUsdCap.toFixed(2)}).`;

  await db
    .collection('users')
    .doc(agentKey.ownerUid)
    .collection('notifications')
    .doc(notifId)
    .set({
      id: notifId,
      type: 'agent_quota_alert',
      severity: isHardLimit ? 'high' : 'medium',
      title,
      body,
      agentKeyId: agentKey.id,
      tenantId: agentKey.tenantId,
      threshold,
      date: usage.date,
      read: false,
      createdAt: FieldValue.serverTimestamp(),
    });

  let emailSent = false;
  const emailSvc =
    options.emailService !== undefined ? options.emailService : EmailService.fromEnv();
  if (emailSvc && agentKey.ownerEmail) {
    try {
      const sendRes = await emailSvc.send({
        to: agentKey.ownerEmail,
        subject: title,
        html: `<p>${escapeHtml(body)}</p><p><strong>Tenant:</strong> ${escapeHtml(agentKey.tenantId)} · <strong>Fecha UTC:</strong> ${escapeHtml(usage.date)}</p>`,
        tag: `agent-quota-${threshold}`,
      });
      emailSent = sendRes.ok;
      if (!sendRes.ok) {
        logger.warn('[agentQuota.alert_email_failed]', {
          agentKeyId: agentKey.id,
          threshold,
          error: sendRes.error,
        });
      }
    } catch (err) {
      logger.warn('[agentQuota.alert_email_threw]', {
        agentKeyId: agentKey.id,
        threshold,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  logger.warn('[agentQuota.threshold_alert]', {
    agentKeyId: agentKey.id,
    tenantId: agentKey.tenantId,
    ownerUid: agentKey.ownerUid,
    date: usage.date,
    threshold,
    requests: usage.requests,
    costUsd: usage.costUsd,
    emailSent,
  });

  return { dispatched: true, alreadySent: false, threshold, emailSent };
}

/**
 * Atomically record usage for an agent key and dispatch deduplicated 80%/100%
 * alerts when utilization crosses those thresholds.
 */
export async function trackAgentUsage(
  agentKey: Pick<
    AgentKeyRecord,
    'id' | 'tenantId' | 'ownerUid' | 'ownerEmail' | 'keyPrefix' | 'dailyRequestCap' | 'dailyCostUsdCap'
  >,
  tokens: number,
  costUsd: number,
  options: {
    date?: string;
    requests?: number;
    idempotencyKey?: string;
    emailService?: EmailService | null;
  } = {},
): Promise<AgentQuotaUsage> {
  if (!Number.isFinite(tokens) || tokens < 0) {
    throw new RangeError('trackAgentUsage: tokens must be finite >= 0');
  }
  if (!Number.isFinite(costUsd) || costUsd < 0) {
    throw new RangeError('trackAgentUsage: costUsd must be finite >= 0');
  }

  const date = options.date ?? todayUtc();
  const requests = options.requests ?? 1;
  const db = getFirestore();
  const docRef = db
    .collection(AGENT_QUOTA_COLLECTION)
    .doc(agentQuotaDocId(agentKey.id, date));

  const next = await db.runTransaction(async (tx) => {
    if (options.idempotencyKey) {
      const idemRef = docRef.collection(IDEMPOTENCY_SUBCOLLECTION).doc(options.idempotencyKey);
      const idemSnap = await tx.get(idemRef);
      if (idemSnap.exists) {
        const snap = await tx.get(docRef);
        const existing = (snap.exists ? (snap.data() as Partial<AgentQuotaUsage>) : {}) ?? {};
        return {
          agentKeyId: agentKey.id,
          tenantId: agentKey.tenantId,
          date,
          requests: existing.requests ?? 0,
          tokens: existing.tokens ?? 0,
          costUsd: existing.costUsd ?? 0,
        };
      }
      tx.set(idemRef, {
        consumedAt: FieldValue.serverTimestamp(),
        tokens,
        costUsd,
        requests,
      });
    }

    const snap = await tx.get(docRef);
    const prev = snap.exists ? (snap.data() as Partial<AgentQuotaUsage>) : {};
    const updated: AgentQuotaUsage = {
      agentKeyId: agentKey.id,
      tenantId: agentKey.tenantId,
      date,
      requests: (prev.requests ?? 0) + requests,
      tokens: (prev.tokens ?? 0) + tokens,
      costUsd: Math.round(((prev.costUsd ?? 0) + costUsd) * 1_000_000) / 1_000_000,
    };

    if (snap.exists) {
      tx.update(docRef, {
        requests: updated.requests,
        tokens: updated.tokens,
        costUsd: updated.costUsd,
        updatedAt: FieldValue.serverTimestamp(),
      });
    } else {
      tx.set(docRef, {
        ...updated,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    return updated;
  });

  const reqRatio = next.requests / agentKey.dailyRequestCap;
  const costRatio = next.costUsd / agentKey.dailyCostUsdCap;
  const maxRatio = Math.max(reqRatio, costRatio);

  if (maxRatio >= 0.8) {
    await dispatchAgentQuotaAlert(agentKey, next, 80, {
      emailService: options.emailService,
    });
  }
  if (maxRatio >= 1.0) {
    await dispatchAgentQuotaAlert(agentKey, next, 100, {
      emailService: options.emailService,
    });
  }

  return next;
}

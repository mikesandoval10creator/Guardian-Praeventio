// SPDX-License-Identifier: MIT
// Sprint 23 Bucket BB — B2D API authentication middleware.
//
// Validates the `Authorization: Bearer pk_*` header carried by every B2D
// API request, resolves the customer + tier, and enforces:
//
//   1. Key existence + status (active, not expired).
//   2. Required scope (or `suite.all` blanket grant).
//   3. Per-tenant daily quota check against `quotaTracker`. The B2D layer
//      reuses the same backing collection so spend is visible from the
//      same ops dashboard as Gemini usage. Tier translation:
//        - `*-pro`  / `suite-pro`   → quotaTier 'gold'
//        - `*-base` / `suite-base`  → quotaTier 'silver'
//        - free / unknown            → quotaTier 'bronze'
//
// On success the request continues with `req.b2dKey` populated. The caller
// is then expected to call `trackB2dUsage(record)` (see usage.ts) AFTER
// the work completes so we only count successful requests against quota
// tail.
//
// Privacy boundary: this middleware NEVER reads tenant Zettelkasten data.
// The api key resolves to a customerId opaque to the rest of the system.

import type { Request, Response, NextFunction } from 'express';

import {
  verifyApiKey,
  type B2dApiKey,
  type B2dScope,
} from '../../services/b2d/apiKeyService.js';
import { checkQuotaLimit } from '../../services/observability/quotaTracker.js';
import {
  verifyAgentKey,
  checkAgentQuotaLimit,
  recordAgentMinuteHit,
} from '../../services/agentQuota/agentQuotaService.js';
import { logger } from '../../utils/logger.js';

/** Express request augmentation — attached after a successful auth pass. */
export interface B2dRequest extends Request {
  b2dKey?: B2dApiKey;
}

/**
 * Returns an Express middleware that requires an active B2D API key with
 * the specified scope. Use one per route:
 *
 * ```ts
 * router.get('/climate/current', b2dAuth('climate.read'), handler);
 * ```
 */
export function b2dAuth(requiredScope: B2dScope) {
  return async (req: Request, res: Response, next: NextFunction): Promise<Response | void> => {
    const auth = req.header('Authorization');
    if (!auth || !auth.startsWith('Bearer pk_')) {
      return res.status(401).json({ error: 'missing_api_key' });
    }
    const rawKey = auth.slice('Bearer '.length).trim();
    if (!rawKey) {
      return res.status(401).json({ error: 'missing_api_key' });
    }

    let record: B2dApiKey | null = null;
    try {
      record = await verifyApiKey(rawKey);
    } catch (err) {
      logger.error('[b2dAuth] verifyApiKey threw', { error: (err as Error)?.message });
      return res.status(500).json({ error: 'auth_check_failed' });
    }

    if (!record) {
      return res.status(401).json({ error: 'invalid_api_key' });
    }

    const hasScope =
      record.scopes.includes(requiredScope) || record.scopes.includes('suite.all');
    if (!hasScope) {
      return res.status(403).json({ error: 'scope_required', required: requiredScope });
    }

    // Optional per-agent identity (`x-agent-key: agk_*`) — isolates runaway
    // agents at their own ceiling BEFORE touching the tenant/human quota.
    const rawAgentKey = req.header('x-agent-key')?.trim();
    if (rawAgentKey) {
      let agentRecord;
      try {
        agentRecord = await verifyAgentKey(rawAgentKey);
      } catch (err) {
        logger.error('[b2dAuth] verifyAgentKey threw', { error: (err as Error)?.message });
        return res.status(500).json({ error: 'auth_check_failed' });
      }
      if (!agentRecord) {
        return res.status(401).json({ error: 'invalid_agent_key' });
      }
      if (agentRecord.status !== 'active') {
        return res.status(403).json({ error: 'agent_key_paused' });
      }
      if (agentRecord.tenantId !== record.customerId) {
        return res.status(403).json({ error: 'agent_tenant_mismatch' });
      }
      const agentHasScope =
        agentRecord.scopes.includes(requiredScope) ||
        agentRecord.scopes.includes('suite.all');
      if (!agentHasScope) {
        return res.status(403).json({ error: 'agent_scope_required', required: requiredScope });
      }
      let agentQuota;
      try {
        agentQuota = await checkAgentQuotaLimit(agentRecord);
      } catch (err) {
        logger.error('[b2dAuth] checkAgentQuotaLimit threw', { error: (err as Error)?.message });
        return res.status(500).json({ error: 'quota_check_failed' });
      }
      if (!agentQuota.allowed) {
        res.setHeader('X-Agent-RateLimit-Limit', String(agentRecord.dailyRequestCap));
        res.setHeader(
          'X-Agent-RateLimit-Remaining',
          String(Math.max(0, agentRecord.dailyRequestCap - agentQuota.usage.requests)),
        );
        return res.status(429).json({
          error: 'agent_quota_exceeded',
          reason: agentQuota.reason,
          agentKeyId: agentRecord.id,
        });
      }
      try {
        await recordAgentMinuteHit(agentRecord.id);
      } catch (err) {
        logger.error('[b2dAuth] recordAgentMinuteHit threw', { error: (err as Error)?.message });
        return res.status(500).json({ error: 'quota_check_failed' });
      }
      res.setHeader('X-Agent-RateLimit-Limit', String(agentRecord.dailyRequestCap));
      res.setHeader(
        'X-Agent-RateLimit-Remaining',
        String(Math.max(0, agentRecord.dailyRequestCap - agentQuota.usage.requests)),
      );
      req.agentKey = {
        id: agentRecord.id,
        tenantId: agentRecord.tenantId,
        ownerUid: agentRecord.ownerUid,
        scopes: agentRecord.scopes,
        status: agentRecord.status,
        dailyRequestCap: agentRecord.dailyRequestCap,
        dailyCostUsdCap: agentRecord.dailyCostUsdCap,
        ratePerMin: agentRecord.ratePerMin,
      };
    }

    // Quota gate (per-customer, per-day).
    let quota;
    try {
      quota = await checkQuotaLimit(record.customerId, record.tier);
    } catch (err) {
      logger.error('[b2dAuth] checkQuotaLimit threw', { error: (err as Error)?.message });
      return res.status(500).json({ error: 'quota_check_failed' });
    }

    if (!quota.allowed) {
      // Surface RateLimit-style headers so SDK clients can back off.
      res.setHeader('X-RateLimit-Limit', String(quota.limit));
      // Quota windows roll at UTC midnight.
      const resetEpoch = Math.floor(
        new Date(`${quota.usage.date}T23:59:59Z`).getTime() / 1000,
      );
      res.setHeader('X-RateLimit-Reset', String(resetEpoch));
      return res
        .status(429)
        .json({ error: 'quota_exceeded', tier: record.tier, reason: quota.reason });
    }

    // Communicate remaining budget on every successful request.
    if (Number.isFinite(quota.limit)) {
      res.setHeader('X-RateLimit-Limit', String(quota.limit));
      const remaining = Math.max(0, quota.limit - quota.usage.geminiRequests);
      res.setHeader('X-RateLimit-Remaining', String(remaining));
    }

    (req as B2dRequest).b2dKey = record;
    return next();
  };
}

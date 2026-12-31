// Praeventio Guard — Round 17 R1.
//
// Server-side audit log helper. Wraps the Firestore Admin write to
// `audit_logs/` with the standard server-stamped fields (userId from
// `req.user`, IP, userAgent, timestamp) so each handler doesn't repeat
// the same five-line block.
//
// Critical rule (mirrored from src/server/routes/audit.ts):
//   • The actor's uid + email come from the verified ID token attached by
//     `verifyAuth`, NOT from req.body. Nothing the client puts in the body
//     can spoof the actor.
//   • Some routes (e.g. /auth/google/callback) are intentionally unauthed —
//     verifyAuth never runs there. For those, callers MAY pass an
//     `actorOverride` carrying { uid, email } recovered from oauth state /
//     session. When `req.user` is undefined AND no override is provided,
//     the helper records `actor = "anonymous"` rather than throwing —
//     observability MUST NEVER break the request path (Round 17 R1).
//
// Usage:
//
//   import { auditServerEvent } from '../middleware/auditLog.js';
//
//   await auditServerEvent(req, 'oauth.unlink', 'oauth', { provider: 'google' });
//
// or with a projectId tag:
//
//   await auditServerEvent(req, 'calendar.sync', 'calendar', { count }, {
//     projectId: 'proj-A',
//   });
//
// The helper is `async` but its returned promise is intentionally
// fire-and-forget at the call site — wrap each `await` in a try/catch (or
// use the no-throw signature below) so an audit failure cannot 5xx the
// real request. The helper itself swallows errors via `logger.error` and
// resolves with `false` on failure, but defensive callers still wrap it.

import type { Request } from 'express';
import { logger } from '../../utils/logger.js';
import { getErrorTracker } from '../../services/observability/index.js';

import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import type {
  LlmAuditTrailZkNodeType,
  RiskNodePayload,
} from '../../services/zettelkasten/types.js';

export type LlmAuditStage =
  | 'prompt'
  | 'response'
  | 'tool_call'
  | 'decision'
  | 'human_override';

/**
 * PR F9-4 (Ola 5) — Pure zero-PII ZK builder for LLM audit-trail events.
 * Never includes userId, userEmail, ip, userAgent, or raw prompt text.
 */
export const LLM_AUDIT_STAGE_TO_ZK_TYPE: Readonly<
  Record<LlmAuditStage, LlmAuditTrailZkNodeType>
> = {
  prompt: 'audit-trail-prompt',
  response: 'audit-trail-response',
  tool_call: 'audit-trail-tool-call',
  decision: 'audit-trail-decision',
  human_override: 'audit-trail-override-by-human',
};

export function buildLlmAuditTrailZkNode(input: {
  projectId: string;
  stage: LlmAuditStage;
  action: string;
  module: string;
  model?: string;
  toolName?: string;
}): RiskNodePayload {
  const type = LLM_AUDIT_STAGE_TO_ZK_TYPE[input.stage];
  return {
    type,
    severity: input.stage === 'human_override' ? 'medium' : 'info',
    title: `Auditoría IA (${input.stage}): ${input.action.slice(0, 60)}`,
    description: `Evento de trazabilidad IA (${type}) en módulo ${input.module}.`,
    metadata: {
      stage: input.stage,
      action: input.action.slice(0, 80),
      module: input.module.slice(0, 60),
      ...(input.model ? { model: input.model.slice(0, 60) } : {}),
      ...(input.toolName ? { toolName: input.toolName.slice(0, 60) } : {}),
    },
    connections: [input.projectId],
    references: ['ISO-45001'],
  };
}

export interface AuditServerEventOptions {
  /** Optional projectId tag for tenant-scoped events. */
  projectId?: string | null;
  /**
   * Override actor identity when `req.user` is unavailable (unauthed
   * callbacks like /auth/google/callback). When omitted and req.user is
   * undefined, actor is recorded as 'anonymous'.
   */
  actorOverride?: { uid: string; email?: string | null };
}

/**
 * Writes a single row into Firestore `audit_logs/`. Returns `true` on
 * success, `false` on failure (so callers can branch on it for tests
 * without ever propagating the underlying Firestore exception). Failures
 * are logged at ERROR severity so they're still captured in observability.
 */
export async function auditServerEvent(
  req: Request,
  action: string,
  module: string,
  details: Record<string, unknown> = {},
  options: AuditServerEventOptions = {},
): Promise<boolean> {
  const reqUser = req.user as { uid?: string; email?: string | null } | undefined;
  const actor = options.actorOverride ?? reqUser ?? { uid: 'anonymous', email: null };
  const userId: string = actor.uid ?? 'anonymous';
  const userEmail: string | null = actor.email ?? null;

  try {
    await getFirestore().collection('audit_logs').add({
      action,
      module,
      details,
      userId,
      userEmail,
      projectId: options.projectId ?? null,
      // Trust level: server-emitted events are the authoritative ones. Client
      // telemetry via POST /api/audit-log is stamped source:'client'.
      source: 'server',
      timestamp: FieldValue.serverTimestamp(),
      ip: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
    return true;
  } catch (error: any) {
    // Observability NEVER breaks the request path. Log + return false so
    // callers (which always wrap in try/catch anyway) keep going.
    logger.error('audit_server_event_failed', {
      action,
      module,
      userId,
      message: error?.message,
    });
    // CLAUDE.md #14: a broken COMPLIANCE trail must be visible in Sentry, not
    // only in logs (a Firestore audit outage would otherwise be silent). The
    // capture is itself guarded — observability must never throw.
    try {
      getErrorTracker().captureException(
        error instanceof Error ? error : new Error(String(error)),
        { endpoint: 'auditServerEvent', tags: { action, module } },
      );
    } catch (captureErr: any) {
      logger.warn?.('audit_sentry_capture_failed', { message: captureErr?.message });
    }
    return false;
  }
}

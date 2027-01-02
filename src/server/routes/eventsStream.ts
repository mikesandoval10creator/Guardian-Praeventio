// SPDX-License-Identifier: MIT
// OLA 3 · A9 Fase 1 — Authenticated SSE stream for project system events.
//
// Endpoint: GET /api/events/stream?projectId=<id>[&types=a,b]
//
// Architectural invariants (ZK-PLAN-MAESTRO-2026-12-31.md §A9 + ADR-0022):
//   1. No JWT in querystring: rejects `token`, `jwt`, `access_token`, `auth`,
//      `authorization`, `id_token` query params with HTTP 400. Clients stream
//      via `fetch()` with `Authorization: Bearer <idToken>` (`verifyAuth`).
//   2. Tenant isolation: enforces `assertProjectMember(callerUid, projectId, db)`
//      (HTTP 403 for non-members or unknown projects).
//   3. Cloud Run multi-replica fan-out: backed by a Firestore `onSnapshot`
//      listener on `projects/{projectId}/system_events` (never an in-process
//      EventEmitter that misses cross-replica writes).
//   4. Reconnection & graceful shutdown: honors `Last-Event-ID`, emits
//      periodic `: heartbeat` SSE comments, and exposes `closeAllEventsStreams()`
//      for SIGTERM handling in `src/server/lifecycle.ts`.
//   5. Thin-event zero-PII/PHI contract: projects each Firestore doc onto a
//      strict allowlist (`eventId`, `type`, `projectId`, `resourceId`,
//      `status`, `occurredAt`). Raw payloads, RUT, emails, and medical/PHI
//      attributes are never transmitted. Zero outbound state webhooks.

import {
  Router,
  type Request,
  type Response,
  type NextFunction,
  type RequestHandler,
} from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';

import { verifyAuth } from '../middleware/verifyAuth.js';
import {
  assertProjectMember,
  ProjectMembershipError,
  type MinimalProjectsDb,
} from '../../services/auth/projectMembership.js';
import { logger } from '../../utils/logger.js';

const FORBIDDEN_AUTH_QUERY_KEYS = [
  'token',
  'jwt',
  'access_token',
  'id_token',
  'auth',
  'authorization',
] as const;

const PROJECT_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const LAST_EVENT_ID_RE = /^[a-zA-Z0-9_.:-]{1,128}$/;
const DEFAULT_HEARTBEAT_MS = 25_000;
const DEFAULT_REPLAY_LIMIT = 50;
const DEFAULT_RETRY_MS = 5_000;

// Mounted BEFORE verifyAuth so both authentication and Firestore subscription
// handlers sit behind express-rate-limit (CodeQL js/missing-rate-limiting).
export const eventsStreamLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) => ipKeyGenerator(req.ip ?? '127.0.0.1'),
});

/**
 * Strict thin-event payload contract emitted over SSE.
 * Intentionally excludes raw payloads, user PII (RUT, email, name), and PHI.
 */
export interface ThinSystemEvent {
  eventId: string;
  type: string;
  projectId: string;
  resourceId: string | null;
  status: string | null;
  occurredAt: string;
}

export interface ProjectEventSubscriptionParams {
  projectId: string;
  lastEventId: string | null;
  allowedTypes: ReadonlySet<string> | null;
  onEvent: (event: ThinSystemEvent) => void;
  onError: (err: unknown) => void;
}

export type UnsubscribeFn = () => void;

export type SubscribeProjectEventsFn = (
  params: ProjectEventSubscriptionParams,
) => UnsubscribeFn;

export interface EventsStreamRouterDeps {
  authMiddleware?: RequestHandler;
  getDb?: () => MinimalProjectsDb;
  assertMember?: (
    callerUid: string,
    projectId: string,
    db: MinimalProjectsDb,
  ) => Promise<void>;
  subscribeProjectEvents?: SubscribeProjectEventsFn;
  heartbeatIntervalMs?: number;
  retryMs?: number;
}

// Track active SSE connections so SIGTERM (`gracefulShutdown`) can close
// listeners and flush responses without hanging Cloud Run termination.
const activeStreamClosers: Array<() => void> = [];

function registerStreamCloser(closer: () => void): void {
  activeStreamClosers.push(closer);
}

function unregisterStreamCloser(closer: () => void): void {
  const idx = activeStreamClosers.indexOf(closer);
  if (idx >= 0) {
    activeStreamClosers.splice(idx, 1);
  }
}

/**
 * Closes all active SSE event streams and unsubscribes their Firestore
 * listeners. Safe to invoke multiple times during SIGTERM graceful shutdown.
 * Returns the number of streams closed.
 */
export function closeAllEventsStreams(): number {
  const closers = [...activeStreamClosers];
  for (const close of closers) {
    try {
      close();
    } catch (err) {
      logger.warn('eventsStream.close failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return closers.length;
}

/**
 * Returns the current count of open SSE event streams on this replica.
 */
export function getActiveEventsStreamCount(): number {
  return activeStreamClosers.length;
}

function sanitizeSseHeaderValue(value: string): string {
  return value.replace(/[\r\n]/g, '').slice(0, 128);
}

function extractIsoTimestamp(raw: Record<string, unknown>): string {
  const candidate = raw.occurredAt ?? raw.timestamp ?? raw.serverTs;
  if (typeof candidate === 'string' && candidate.trim().length > 0) {
    return candidate.trim();
  }
  if (typeof candidate === 'number' && Number.isFinite(candidate)) {
    return new Date(candidate).toISOString();
  }
  if (
    candidate &&
    typeof candidate === 'object' &&
    'toDate' in candidate &&
    typeof (candidate as { toDate?: unknown }).toDate === 'function'
  ) {
    const d = (candidate as { toDate: () => Date }).toDate();
    if (d instanceof Date && !Number.isNaN(d.getTime())) {
      return d.toISOString();
    }
  }
  return new Date().toISOString();
}

function readOptionalSafeString(
  raw: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const value = raw[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim().slice(0, 128);
    }
  }
  return null;
}

/**
 * Projects a raw Firestore `system_events` document into a strict thin event.
 * Drops all arbitrary payload keys, PII, and PHI by construction.
 */
export function toThinSystemEvent(
  docId: string,
  raw: Record<string, unknown>,
  fallbackProjectId: string,
): ThinSystemEvent {
  const eventId =
    readOptionalSafeString(raw, ['id', 'eventId']) ?? sanitizeSseHeaderValue(docId);
  const type = readOptionalSafeString(raw, ['type']) ?? 'system.event';
  const projectId =
    readOptionalSafeString(raw, ['projectId']) ?? fallbackProjectId;
  const resourceId = readOptionalSafeString(raw, [
    'resourceId',
    'entityId',
    'targetId',
    'nodeId',
  ]);
  const status = readOptionalSafeString(raw, ['status', 'severity']);
  const occurredAt = extractIsoTimestamp(raw);

  return {
    eventId,
    type,
    projectId,
    resourceId,
    status,
    occurredAt,
  };
}

/**
 * Formats a `ThinSystemEvent` into a spec-compliant SSE frame.
 * Strips CR/LF from `id:` and `event:` fields to prevent frame injection and
 * escapes HTML-significant characters inside the JSON payload.
 */
export function formatSseEvent(event: ThinSystemEvent): string {
  const safeId = sanitizeSseHeaderValue(event.eventId);
  const safeEvent = sanitizeSseHeaderValue(event.type) || 'message';
  const safeJson = JSON.stringify(event)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
  return `id: ${safeId}\nevent: ${safeEvent}\ndata: ${safeJson}\n\n`;
}

function parseAllowedTypes(rawTypes: unknown): ReadonlySet<string> | null {
  if (typeof rawTypes !== 'string' || rawTypes.trim().length === 0) {
    return null;
  }
  const parsed = rawTypes
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part.length <= 64);
  return parsed.length > 0 ? new Set(parsed) : null;
}

function createFirestoreEventSubscriber(
  getFirestoreInstance: () => Firestore,
): SubscribeProjectEventsFn {
  return ({ projectId, lastEventId, allowedTypes, onEvent, onError }) => {
    const db = getFirestoreInstance();
    const collectionRef = db.collection(`projects/${projectId}/system_events`);
    const query = collectionRef
      .orderBy('serverTs', 'desc')
      .limit(DEFAULT_REPLAY_LIMIT);

    let initialBatchProcessed = false;
    const deliveredIds = new Set<string>();

    const unsubscribe = query.onSnapshot(
      (snapshot) => {
        if (!initialBatchProcessed) {
          initialBatchProcessed = true;
          // Docs arrive newest-first; reverse to emit chronologically.
          const ordered = [...snapshot.docs].reverse();
          let startIdx = 0;

          if (lastEventId) {
            const matchIdx = ordered.findIndex((doc) => {
              const data = (doc.data() ?? {}) as Record<string, unknown>;
              const candidateId =
                typeof data.id === 'string' && data.id.length > 0
                  ? data.id
                  : doc.id;
              return candidateId === lastEventId || doc.id === lastEventId;
            });
            // Replay strictly after `lastEventId`. If not in window, replay
            // the recent window so the reconnecting client catches up safely.
            startIdx = matchIdx >= 0 ? matchIdx + 1 : 0;
          } else {
            // Fresh connection without Last-Event-ID: only stream live events
            // arriving after initial snapshot, avoiding stale replay bursts.
            for (const doc of ordered) {
              deliveredIds.add(doc.id);
            }
            return;
          }

          for (const doc of ordered.slice(startIdx)) {
            deliveredIds.add(doc.id);
            const thin = toThinSystemEvent(
              doc.id,
              (doc.data() ?? {}) as Record<string, unknown>,
              projectId,
            );
            if (!allowedTypes || allowedTypes.has(thin.type)) {
              onEvent(thin);
            }
          }
          return;
        }

        for (const change of snapshot.docChanges()) {
          if (change.type !== 'added') continue;
          if (deliveredIds.has(change.doc.id)) continue;
          deliveredIds.add(change.doc.id);
          const thin = toThinSystemEvent(
            change.doc.id,
            (change.doc.data() ?? {}) as Record<string, unknown>,
            projectId,
          );
          if (!allowedTypes || allowedTypes.has(thin.type)) {
            onEvent(thin);
          }
        }
      },
      (err) => {
        onError(err);
      },
    );

    return unsubscribe;
  };
}

const defaultAuthMiddleware: RequestHandler = (req, res, next) => {
  void verifyAuth(req, res, next);
};

/**
 * Factory for the authenticated SSE events router (GET /stream).
 * Supports dependency injection for hermetic unit and Supertest suites.
 */
export function createEventsStreamRouter(
  deps: EventsStreamRouterDeps = {},
): Router {
  const router = Router();
  const authMiddleware: RequestHandler = deps.authMiddleware ?? defaultAuthMiddleware;
  const getDb = deps.getDb ?? (() => getFirestore() as unknown as MinimalProjectsDb);
  const assertMember = deps.assertMember ?? assertProjectMember;
  const subscribeProjectEvents =
    deps.subscribeProjectEvents ??
    createFirestoreEventSubscriber(() => getFirestore());
  const heartbeatIntervalMs = deps.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;
  const safeRetryMs = Math.max(
    0,
    Math.floor(Number(deps.retryMs ?? DEFAULT_RETRY_MS) || DEFAULT_RETRY_MS),
  );

  // Guard 1 (runs BEFORE auth): reject any auth credential passed in the URL
  // querystring so tokens never leak into Cloud Run access logs or proxies.
  const rejectQueryAuthTokens: RequestHandler = (
    req: Request,
    res: Response,
    next: NextFunction,
  ) => {
    const queryKeys = Object.keys(req.query ?? {}).map((k) => k.toLowerCase());
    const offending = FORBIDDEN_AUTH_QUERY_KEYS.find((forbidden) =>
      queryKeys.includes(forbidden),
    );
    if (offending) {
      res.status(400).json({
        error:
          'Auth tokens are forbidden in query parameters; use Authorization: Bearer header',
      });
      return;
    }
    next();
  };

  router.get(
    '/stream',
    eventsStreamLimiter,
    rejectQueryAuthTokens,
    authMiddleware,
    async (req: Request, res: Response) => {
      const callerUid = req.user?.uid;
      if (!callerUid) {
        return res.status(401).json({ error: 'Unauthorized: Missing caller uid' });
      }

      const rawProjectId = req.query.projectId;
      const projectMatch =
        typeof rawProjectId === 'string' ? PROJECT_ID_RE.exec(rawProjectId) : null;
      if (!projectMatch) {
        return res.status(400).json({ error: 'Invalid or missing projectId' });
      }
      const projectId = projectMatch[0];

      const rawLastEventId = req.header('last-event-id');
      let lastEventId: string | null = null;
      if (typeof rawLastEventId === 'string' && rawLastEventId.trim().length > 0) {
        const trimmed = rawLastEventId.trim();
        if (!LAST_EVENT_ID_RE.test(trimmed)) {
          return res.status(400).json({ error: 'Invalid Last-Event-ID header' });
        }
        lastEventId = trimmed;
      }

      const allowedTypes = parseAllowedTypes(req.query.types);

      try {
        const db = getDb();
        await assertMember(callerUid, projectId, db);
      } catch (err) {
        if (err instanceof ProjectMembershipError) {
          return res.status(err.httpStatus).json({ error: 'forbidden' });
        }
        logger.error('eventsStream.membership check failed', err, { projectId });
        return res.status(500).json({ error: 'Failed to verify project access' });
      }

      // Open SSE stream.
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      if (typeof res.flushHeaders === 'function') {
        res.flushHeaders();
      }

      let closed = false;
      let unsubscribe: UnsubscribeFn | null = null;
      let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        unregisterStreamCloser(cleanup);
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (unsubscribe) {
          try {
            unsubscribe();
          } catch (err) {
            logger.warn('eventsStream.unsubscribe failed', {
              projectId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          unsubscribe = null;
        }
        if (!res.writableEnded) {
          res.end();
        }
      };

      registerStreamCloser(cleanup);
      req.on('close', cleanup);
      res.on('close', cleanup);

      // Emit initial retry directive + connected comment so clients know the
      // stream is live immediately without waiting for the first domain event.
      res.write(`retry: ${safeRetryMs}\n: connected\n\n`);

      if (heartbeatIntervalMs > 0) {
        heartbeatTimer = setInterval(() => {
          if (closed || res.writableEnded) {
            cleanup();
            return;
          }
          res.write(': heartbeat\n\n');
        }, heartbeatIntervalMs);
        if (typeof heartbeatTimer.unref === 'function') {
          heartbeatTimer.unref();
        }
      }

      try {
        unsubscribe = subscribeProjectEvents({
          projectId,
          lastEventId,
          allowedTypes,
          onEvent: (event) => {
            if (closed || res.writableEnded) return;
            res.write(formatSseEvent(event));
          },
          onError: (err) => {
            logger.error('eventsStream.subscription error', err, { projectId });
            if (!closed && !res.writableEnded) {
              res.write('event: stream.error\ndata: {"error":"subscription_interrupted"}\n\n');
            }
            cleanup();
          },
        });
      } catch (err) {
        logger.error('eventsStream.subscribe failed', err, { projectId });
        cleanup();
      }

      return undefined;
    },
  );

  return router;
}

const defaultRouter = createEventsStreamRouter();

export default defaultRouter;

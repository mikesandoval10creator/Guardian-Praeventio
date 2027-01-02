// SPDX-License-Identifier: MIT
//
// [Vida-Safety][ADR-0015] Industrial IoT lost-heartbeat detector.
//
// Problem closed:
//   `POST /api/iot/devices/register` enrols physical life-safety sensors
//   (`gas_sensor`, `co_meter`, `wind_anemometer`, `pressure_gauge`, etc.) into
//   `tenants/{tenantId}/iot_devices/{deviceId}`, and `mqttTelemetryBridge.ts`
//   ingests their telemetry. Before this job, if a sensor died (battery
//   depleted, radio jammed, power cut, or gateway offline), silence looked
//   identical to "no hazard readings" — a silent blind spot in life-safety
//   monitoring.
//
// Invariants enforced:
//   - V1 (Paginated scan): never silently truncates at `.limit(N)`; paginates
//     both `tenants` and `iot_devices` with `orderBy('__name__').startAfter(...)`.
//   - V2 (At-least-once escalation): claims the escalation marker inside a
//     Firestore transaction (`claimEscalationMarker`) BEFORE calling the
//     external notifier, and only marks delivered after the notifier resolves.
//   - V5 (Observable no-notifier gap): when no notifier hook is wired, records
//     `deliverySkipped: true` (`markEscalationWithoutNotifier`) and reclaims
//     immediately once a notifier is configured (`retrySkipped: true`).
//   - Same-day re-outage detection: the idempotency marker key includes the
//     device's last observed heartbeat epoch (`lastHeartbeatMs ?? 'never'`).
//     If a device recovers (sends a fresh heartbeat) and later drops again on
//     the same day, it produces a new key and triggers a fresh alert.

import type { DocumentReference, Firestore, Query } from 'firebase-admin/firestore';
import { logger } from '../../utils/logger.js';
import {
  claimEscalationMarker,
  markEscalationDelivered,
  markEscalationWithoutNotifier,
} from './escalationMarker.js';

/** Default silence window before an active IoT sensor is considered lost (15 min). */
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 15 * 60_000;

/** Lower clamp for per-device heartbeat timeout overrides (1 min). */
export const MIN_HEARTBEAT_TIMEOUT_MS = 60_000;

/** Upper clamp for per-device heartbeat timeout overrides (24 h). */
export const MAX_HEARTBEAT_TIMEOUT_MS = 24 * 60 * 60_000;

/** Grace window after registration before a silent sensor triggers `never_reported` (15 min). */
export const DEFAULT_GRACE_PERIOD_MS = 15 * 60_000;

/** Default Firestore pagination size for tenants and devices. */
export const DEFAULT_PAGE_SIZE = 200;

export type LostHeartbeatReason = 'heartbeat_stale' | 'never_reported';

export interface IoTDeviceRecord {
  projectId?: string;
  type?: string;
  status?: string;
  zoneId?: string;
  /** Most recent heartbeat / telemetry timestamp (ISO, epoch ms, Date, or Firestore Timestamp). */
  lastHeartbeatAt?: unknown;
  lastSeenAt?: unknown;
  lastTelemetryAt?: unknown;
  /** Registration timestamp used for `never_reported` grace evaluation. */
  createdAt?: unknown;
  registeredAtIso?: unknown;
  /** Optional per-device timeout override in milliseconds. */
  heartbeatTimeoutMs?: unknown;
  /** Last persisted health state set by this job (`healthy` | `lost`). */
  heartbeatState?: string;
  heartbeatLostSinceIso?: string | null;
}

export type HeartbeatEvaluation =
  | {
      status: 'ignored';
      reason: 'inactive_status';
    }
  | {
      status: 'healthy';
      lastHeartbeatMs: number | null;
      timeoutMs: number;
      inGracePeriod: boolean;
    }
  | {
      status: 'lost';
      reason: LostHeartbeatReason;
      lastHeartbeatMs: number | null;
      silentMs: number;
      timeoutMs: number;
    };

export interface LostHeartbeatFinding {
  tenantId: string;
  projectId: string;
  deviceId: string;
  deviceType: string;
  zoneId: string | null;
  reason: LostHeartbeatReason;
  lastHeartbeatIso: string | null;
  silentMs: number;
  timeoutMs: number;
  detectedAtIso: string;
  markerKey: string;
}

export interface CheckLostHeartbeatsDeps {
  db: Firestore;
  /** Override clock for deterministic tests. */
  now?: () => Date;
  /** Default silence threshold in milliseconds (default 15 min). */
  defaultTimeoutMs?: number;
  /** Grace period for newly registered devices that have never reported (default 15 min). */
  gracePeriodMs?: number;
  /** Optional tenant allow-list to scope a run without scanning all tenants. */
  tenantIds?: string[];
  /** Page size for tenant pagination (default 200). */
  tenantPageSize?: number;
  /** Page size for device pagination (default 200). */
  devicePageSize?: number;
  /** Lease duration forwarded to `claimEscalationMarker`. */
  claimLeaseMs?: number;
  /** Backoff window forwarded to `claimEscalationMarker` for skipped markers. */
  skippedRetryMs?: number;
  /** External notification hook (FCM / Pager / Webhook / Ops alert). */
  notifyLostHeartbeat?: (finding: LostHeartbeatFinding) => Promise<void>;
}

export interface CheckLostHeartbeatsResult {
  tenantsScanned: number;
  devicesScanned: number;
  healthy: number;
  recovered: number;
  lostDetected: number;
  escalationsEmitted: number;
  escalationsSkippedIdempotent: number;
  escalationsInFlight: number;
  escalationsSkippedNoNotifier: number;
  errors: number;
  findings: LostHeartbeatFinding[];
  startedAtIso: string;
  finishedAtIso: string;
}

/**
 * Parses a timestamp from ISO string, epoch ms number, Date, or Firestore
 * Timestamp-like object (`toMillis()` / `toDate()`). Returns `null` when
 * absent or unparseable.
 */
export function resolveTimestampMs(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof raw === 'object') {
    const maybeTs = raw as { toMillis?: () => unknown; toDate?: () => unknown };
    if (typeof maybeTs.toMillis === 'function') {
      const ms = maybeTs.toMillis();
      if (typeof ms === 'number' && Number.isFinite(ms)) return ms;
    }
    if (typeof maybeTs.toDate === 'function') {
      const dt = maybeTs.toDate();
      if (dt instanceof Date && Number.isFinite(dt.getTime())) return dt.getTime();
    }
  }
  return null;
}

/**
 * Resolves the effective heartbeat timeout for a device, clamping any valid
 * per-device override within safe operational bounds `[1m, 24h]`.
 */
export function resolveEffectiveTimeoutMs(
  deviceTimeoutRaw: unknown,
  defaultTimeoutMs: number = DEFAULT_HEARTBEAT_TIMEOUT_MS,
): number {
  const safeDefault =
    Number.isFinite(defaultTimeoutMs) && defaultTimeoutMs >= MIN_HEARTBEAT_TIMEOUT_MS
      ? Math.min(defaultTimeoutMs, MAX_HEARTBEAT_TIMEOUT_MS)
      : DEFAULT_HEARTBEAT_TIMEOUT_MS;

  if (typeof deviceTimeoutRaw === 'number' && Number.isFinite(deviceTimeoutRaw) && deviceTimeoutRaw > 0) {
    return Math.min(Math.max(deviceTimeoutRaw, MIN_HEARTBEAT_TIMEOUT_MS), MAX_HEARTBEAT_TIMEOUT_MS);
  }
  return safeDefault;
}

/**
 * Pure evaluation of a single IoT device's heartbeat freshness.
 */
export function evaluateDeviceHeartbeat(
  device: IoTDeviceRecord,
  nowMs: number,
  opts?: { defaultTimeoutMs?: number; gracePeriodMs?: number },
): HeartbeatEvaluation {
  if (device.status !== 'active') {
    return { status: 'ignored', reason: 'inactive_status' };
  }

  const timeoutMs = resolveEffectiveTimeoutMs(
    device.heartbeatTimeoutMs,
    opts?.defaultTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS,
  );
  const gracePeriodMs = opts?.gracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS;

  const lastHeartbeatMs =
    resolveTimestampMs(device.lastHeartbeatAt) ??
    resolveTimestampMs(device.lastSeenAt) ??
    resolveTimestampMs(device.lastTelemetryAt);

  if (lastHeartbeatMs !== null) {
    const silentMs = Math.max(0, nowMs - lastHeartbeatMs);
    if (silentMs >= timeoutMs) {
      return {
        status: 'lost',
        reason: 'heartbeat_stale',
        lastHeartbeatMs,
        silentMs,
        timeoutMs,
      };
    }
    return {
      status: 'healthy',
      lastHeartbeatMs,
      timeoutMs,
      inGracePeriod: false,
    };
  }

  // Device has never reported a heartbeat — check registration grace period.
  const registeredMs =
    resolveTimestampMs(device.createdAt) ?? resolveTimestampMs(device.registeredAtIso);
  if (registeredMs === null) {
    // Active device with neither heartbeat nor registration timestamp: fail safe
    // by flagging as never_reported rather than staying silently invisible.
    return {
      status: 'lost',
      reason: 'never_reported',
      lastHeartbeatMs: null,
      silentMs: gracePeriodMs,
      timeoutMs: gracePeriodMs,
    };
  }

  const sinceRegistrationMs = Math.max(0, nowMs - registeredMs);
  if (sinceRegistrationMs >= gracePeriodMs) {
    return {
      status: 'lost',
      reason: 'never_reported',
      lastHeartbeatMs: null,
      silentMs: sinceRegistrationMs,
      timeoutMs: gracePeriodMs,
    };
  }

  return {
    status: 'healthy',
    lastHeartbeatMs: null,
    timeoutMs: gracePeriodMs,
    inGracePeriod: true,
  };
}

/**
 * Deterministic idempotency key for a lost-heartbeat outage.
 *
 * Includes `lastHeartbeatMs ?? 'never'` so that:
 *   - Repeated sweeps during the SAME outage hit the same marker (idempotent).
 *   - A device that recovers (updates `lastHeartbeatAt`) and later goes silent
 *     again on the same day produces a NEW marker key and triggers a new alert.
 */
export function buildLostHeartbeatMarkerKey(
  deviceId: string,
  lastHeartbeatMs: number | null,
  dayIso: string,
): string {
  const safeDeviceId = deviceId.replace(/[^A-Za-z0-9_\-:.]/g, '_');
  const anchor = lastHeartbeatMs !== null ? String(lastHeartbeatMs) : 'never';
  return `${safeDeviceId}_lost_${anchor}_${dayIso.slice(0, 10)}`;
}

async function listTenantIdsPaginated(
  db: Firestore,
  pageSize: number,
): Promise<string[]> {
  const ids: string[] = [];
  let query: Query = db.collection('tenants').orderBy('__name__').limit(pageSize);

  while (true) {
    const snap = await query.get();
    for (const doc of snap.docs) {
      ids.push(doc.id);
    }
    if (snap.docs.length < pageSize) break;
    const lastDoc = snap.docs[snap.docs.length - 1];
    query = db
      .collection('tenants')
      .orderBy('__name__')
      .startAfter(lastDoc)
      .limit(pageSize);
  }
  return ids;
}

async function bestEffortSetDeviceState(
  deviceRef: DocumentReference,
  update: Record<string, unknown>,
  context: { tenantId: string; deviceId: string },
): Promise<void> {
  try {
    await deviceRef.set(update, { merge: true });
  } catch (err) {
    logger.warn?.('check_lost_heartbeats.device_state_update_failed', {
      tenantId: context.tenantId,
      deviceId: context.deviceId,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Scans all active IoT devices across tenants (fully paginated) and escalates
 * any sensor whose heartbeat is stale or never reported beyond the configured
 * threshold, using `escalationMarker` for at-least-once delivery.
 */
export async function runCheckLostHeartbeats(
  deps: CheckLostHeartbeatsDeps,
): Promise<CheckLostHeartbeatsResult> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now();
  const tenantPageSize = Math.max(1, deps.tenantPageSize ?? DEFAULT_PAGE_SIZE);
  const devicePageSize = Math.max(1, deps.devicePageSize ?? DEFAULT_PAGE_SIZE);
  const defaultTimeoutMs = deps.defaultTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
  const gracePeriodMs = deps.gracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS;

  const result: CheckLostHeartbeatsResult = {
    tenantsScanned: 0,
    devicesScanned: 0,
    healthy: 0,
    recovered: 0,
    lostDetected: 0,
    escalationsEmitted: 0,
    escalationsSkippedIdempotent: 0,
    escalationsInFlight: 0,
    escalationsSkippedNoNotifier: 0,
    errors: 0,
    findings: [],
    startedAtIso: startedAt.toISOString(),
    finishedAtIso: '',
  };

  let tenantIds: string[];
  if (deps.tenantIds) {
    tenantIds = deps.tenantIds;
  } else {
    try {
      tenantIds = await listTenantIdsPaginated(deps.db, tenantPageSize);
    } catch (err) {
      logger.error?.('check_lost_heartbeats.tenant_scan_failed', err, {});
      result.errors += 1;
      result.finishedAtIso = now().toISOString();
      return result;
    }
  }

  for (const tenantId of tenantIds) {
    result.tenantsScanned += 1;

    try {
      let deviceQuery: Query = deps.db
        .collection('tenants')
        .doc(tenantId)
        .collection('iot_devices')
        .where('status', '==', 'active')
        .orderBy('__name__')
        .limit(devicePageSize);

      while (true) {
        const snap = await deviceQuery.get();

        for (const doc of snap.docs) {
          result.devicesScanned += 1;
          const device = (doc.data() ?? {}) as IoTDeviceRecord;
          const evalDate = now();
          const evalNowMs = evalDate.getTime();
          const evalNowIso = evalDate.toISOString();

          const evaluation = evaluateDeviceHeartbeat(device, evalNowMs, {
            defaultTimeoutMs,
            gracePeriodMs,
          });

          if (evaluation.status === 'ignored') {
            continue;
          }

          if (evaluation.status === 'healthy') {
            result.healthy += 1;
            if (device.heartbeatState === 'lost') {
              result.recovered += 1;
              await bestEffortSetDeviceState(
                doc.ref,
                {
                  heartbeatState: 'healthy',
                  heartbeatLostSinceIso: null,
                  heartbeatRecoveredAtIso: evalNowIso,
                },
                { tenantId, deviceId: doc.id },
              );
            }
            continue;
          }

          // Device heartbeat is lost.
          result.lostDetected += 1;
          const projectId =
            typeof device.projectId === 'string' && device.projectId.length > 0
              ? device.projectId
              : tenantId;
          const deviceType =
            typeof device.type === 'string' && device.type.length > 0
              ? device.type
              : 'other';
          const zoneId =
            typeof device.zoneId === 'string' && device.zoneId.length > 0
              ? device.zoneId
              : null;

          const markerKey = buildLostHeartbeatMarkerKey(
            doc.id,
            evaluation.lastHeartbeatMs,
            evalNowIso,
          );

          const finding: LostHeartbeatFinding = {
            tenantId,
            projectId,
            deviceId: doc.id,
            deviceType,
            zoneId,
            reason: evaluation.reason,
            lastHeartbeatIso:
              evaluation.lastHeartbeatMs !== null
                ? new Date(evaluation.lastHeartbeatMs).toISOString()
                : null,
            silentMs: evaluation.silentMs,
            timeoutMs: evaluation.timeoutMs,
            detectedAtIso: evalNowIso,
            markerKey,
          };
          result.findings.push(finding);

          // Best-effort state transition on device document for dashboards.
          if (device.heartbeatState !== 'lost') {
            await bestEffortSetDeviceState(
              doc.ref,
              {
                heartbeatState: 'lost',
                heartbeatLostSinceIso: evalNowIso,
              },
              { tenantId, deviceId: doc.id },
            );
          }

          const markerRef = deps.db
            .collection('tenants')
            .doc(tenantId)
            .collection('iot_devices')
            .doc(doc.id)
            .collection('heartbeat_escalations')
            .doc(markerKey);

          const markerPayload: Record<string, unknown> = {
            tenantId,
            projectId,
            deviceId: doc.id,
            deviceType,
            zoneId,
            reason: evaluation.reason,
            lastHeartbeatIso: finding.lastHeartbeatIso,
            silentMs: evaluation.silentMs,
            timeoutMs: evaluation.timeoutMs,
            detectedAtIso: evalNowIso,
          };

          try {
            const outcome = await claimEscalationMarker({
              db: deps.db,
              markerRef,
              payload: markerPayload,
              now: evalDate,
              leaseMs: deps.claimLeaseMs,
              retrySkipped: Boolean(deps.notifyLostHeartbeat),
              skippedRetryMs: deps.skippedRetryMs,
            });

            if (outcome === 'already-delivered') {
              result.escalationsSkippedIdempotent += 1;
              continue;
            }
            if (outcome === 'in-flight') {
              result.escalationsInFlight += 1;
              continue;
            }

            if (!deps.notifyLostHeartbeat) {
              await markEscalationWithoutNotifier(markerRef, markerPayload, evalDate);
              result.escalationsSkippedNoNotifier += 1;
              continue;
            }

            await deps.notifyLostHeartbeat(finding);
            result.escalationsEmitted += 1;

            try {
              await markEscalationDelivered(markerRef, markerPayload, now());
            } catch (markErr) {
              // At-least-once contract: log partial state; next sweep will retry
              // after lease expiry rather than silently losing the alert.
              logger.error?.('check_lost_heartbeats.mark_delivered_failed', markErr, {
                tenantId,
                deviceId: doc.id,
                markerKey,
              });
              result.errors += 1;
            }
          } catch (escErr) {
            logger.error?.('check_lost_heartbeats.escalation_failed', escErr, {
              tenantId,
              deviceId: doc.id,
              markerKey,
            });
            result.errors += 1;
          }
        }

        if (snap.docs.length < devicePageSize) break;
        const lastDoc = snap.docs[snap.docs.length - 1];
        deviceQuery = deps.db
          .collection('tenants')
          .doc(tenantId)
          .collection('iot_devices')
          .where('status', '==', 'active')
          .orderBy('__name__')
          .startAfter(lastDoc)
          .limit(devicePageSize);
      }
    } catch (tenantErr) {
      logger.error?.('check_lost_heartbeats.tenant_devices_scan_failed', tenantErr, {
        tenantId,
      });
      result.errors += 1;
    }
  }

  result.finishedAtIso = now().toISOString();
  return result;
}

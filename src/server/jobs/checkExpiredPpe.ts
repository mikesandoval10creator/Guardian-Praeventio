// SPDX-License-Identifier: MIT
//
// Sprint 28 H26 — EPP expiry reaper.
//
// Cron-invoked job that scans `projects/{p}/epp_assignments` for entries
// whose `expiresAt` (ISO string) has passed while `status` is still
// `active`. For every expired assignment we:
//
//   • create a corrective-action finding in `projects/{pid}/findings`
//     (Phase 5 arista A3 — deterministic id `epp-expiry_{assignmentId}`,
//     so re-runs never duplicate and a closed finding is never reopened),
//   • notify the project's supervisors via FCM push,
//   • write an `audit_logs` row with `action: 'ppe.expired'`,
//   • write a per-project `notifications` doc so the supervisor sees
//     the alert in the UI even if the device push fails / is muted,
//   • flip the assignment to `status: 'expired'` so the next pass does
//     not re-notify (idempotent: only `active` → `expired` ever).
//
// Designed to run from Cloud Scheduler via POST /api/maintenance/check-overdue
// at ~1 h cadence — see `routes/maintenance.ts` for the wrapper.
//
// Mirrors the shape of `checkOverdueMaintenance.ts` (Bucket K.3) so the
// HTTP handler can call both back-to-back and consolidate counts.

import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { getMessaging, Messaging } from 'firebase-admin/messaging';
import { tracedAsync } from '../../services/observability/tracing.js';
import { logger } from '../../utils/logger.js';
import {
  ensureExpiryFinding,
  formatDateCl,
  priorityFromCriticality,
} from './expiryFindings.js';
import {
  claimEscalationMarker,
  markEscalationDelivered,
} from './escalationMarker.js';
// Fase 3 (2026-12-27) — el EPP vencido ahora emite `epp-replacement-due` al
// Zettelkasten (id del catálogo en families/personalEppNodeRegistry.ts:59).
// Best-effort: la escritura al grafo nunca bloquea el reapeo ni el audit.
import { serverWriteNodes } from '../services/serverZkNodeWriter.js';
import type { RiskNodePayload } from '../../services/zettelkasten/types.js';

/** Lazy accessors — keep firebase-admin out of import cycles. */
type FirestoreFactory = () => Firestore;
type MessagingFactory = () => Messaging;

/**
 * Per-project supervisor notifier. Decoupled from
 * `sendToProjectSupervisors` (in routes/emergency.ts) so this job can be
 * unit-tested without hauling in the express Request shape.
 */
export type SupervisorNotifier = (args: {
  projectId: string;
  payload: { title: string; body: string; data?: Record<string, string> };
  db: Firestore;
  messaging: Messaging;
}) => Promise<{ notified: number; failed: number; supervisorEmails: string[] }>;

export interface CheckExpiredPpeOptions {
  /** Firestore handle factory. Default reads from firebase-admin. */
  getDb?: FirestoreFactory;
  /** FCM messaging factory. Default reads from firebase-admin. */
  getMessaging?: MessagingFactory;
  /**
   * Supervisor notification function. Defaults to a no-op that returns
   * zero counts so the job is testable without firebase-admin loaded.
   * The HTTP route wires the real `sendToProjectSupervisors`.
   */
  notifySupervisors?: SupervisorNotifier;
  /** Override of "now" for tests / replays. Default `new Date()`. */
  now?: () => Date;
  /** Page size for the project scan. Default 100. */
  projectLimit?: number;
  /** Page size for the per-project assignment scan. Default 200. */
  assignmentLimit?: number;
}

export interface CheckExpiredPpeResult {
  /** Number of assignments scanned across all projects. */
  scanned: number;
  /** Number of assignments transitioned `active` → `expired`. */
  expired: number;
  /** Number of supervisor push deliveries successfully dispatched. */
  notified: number;
  /** Number of corrective-action findings created in projects/{pid}/findings. */
  findingsCreated: number;
}

/**
 * Scan + reap. Returns counts so the HTTP wrapper can surface progress
 * to the operator dashboard.
 */
export async function checkExpiredPpe(
  opts: CheckExpiredPpeOptions = {},
): Promise<CheckExpiredPpeResult> {
  return tracedAsync(
    'job.check_expired_ppe',
    {
      projectLimit: opts.projectLimit ?? 100,
      assignmentLimit: opts.assignmentLimit ?? 200,
    },
    () => checkExpiredPpeInner(opts),
  );
}

async function checkExpiredPpeInner(
  opts: CheckExpiredPpeOptions = {},
): Promise<CheckExpiredPpeResult> {
  const db = opts.getDb
    ? opts.getDb()
    : getFirestore();
  const messaging = opts.getMessaging
    ? opts.getMessaging()
    : getMessaging();
  const notifySupervisors: SupervisorNotifier =
    opts.notifySupervisors ??
    (async () => ({ notified: 0, failed: 0, supervisorEmails: [] }));
  const now = (opts.now ?? (() => new Date()))();
  const projectLimit = opts.projectLimit ?? 100;
  const assignmentLimit = opts.assignmentLimit ?? 200;

  let scanned = 0;
  let expired = 0;
  let notified = 0;
  let findingsCreated = 0;
  const nowIso = now.toISOString();

  let projectQuery = db.collection('projects').orderBy('__name__').limit(projectLimit);
  while (true) {
    const projectsSnap = await projectQuery.get();
    for (const projectDoc of projectsSnap.docs) {
      const projectId = projectDoc.id;
      let assignmentQuery = db
        .collection('projects')
        .doc(projectId)
        .collection('epp_assignments')
        .where('status', '==', 'active')
        .orderBy('__name__')
        .limit(assignmentLimit);

      while (true) {
        const assignSnap = await assignmentQuery.get();
        for (const assignmentDoc of assignSnap.docs) {
      scanned += 1;
      const a = assignmentDoc.data() as {
        workerId?: string;
        workerName?: string;
        eppItemId?: string;
        eppItemName?: string;
        expiresAt?: string | null;
        criticality?: string;
      };

      // Defensive: only act on a string ISO date that's strictly past.
      if (!a.expiresAt || typeof a.expiresAt !== 'string') continue;
      if (a.expiresAt >= nowIso) continue;

      // V1 (at-least-once): claim escalation marker BEFORE notifying and BEFORE
      // flipping `status: 'expired'`. If the pod crashes or FCM fails, the
      // assignment stays `active` so the next sweep retries after the lease.
      const itemLabel = a.eppItemName ?? 'EPP sin nombre';
      const workerLabel = a.workerName ?? a.workerId ?? 'trabajador sin identificar';
      const findingId = `epp-expiry_${assignmentDoc.id}`;
      const markerPayload = {
        kind: 'ppe.expired',
        projectId,
        assignmentId: assignmentDoc.id,
        findingId,
      };
      const markerRef = db
        .collection('projects')
        .doc(projectId)
        .collection('expiry_escalation_markers')
        .doc(findingId);

      const claimOutcome = await claimEscalationMarker({
        db,
        markerRef,
        payload: markerPayload,
        now,
      });
      if (claimOutcome === 'in-flight') {
        continue;
      }

      // Phase 5 arista A3 — materialise the corrective-action finding
      // BEFORE flipping the assignment. Deterministic id + get-then-set keeps
      // replays from duplicating or clobbering a finding already closed.
      const findingCreated = await ensureExpiryFinding(
        db,
        projectId,
        findingId,
        now,
        {
          title: `EPP vencido: ${itemLabel} — ${workerLabel}`,
          description:
            `El EPP "${itemLabel}" asignado a ${workerLabel} venció el ` +
            `${formatDateCl(a.expiresAt)}. Reemplazar o recertificar el equipo ` +
            `y registrar la nueva entrega al trabajador.`,
          priority: priorityFromCriticality(a.criticality),
          source: 'epp_expiry',
          extra: {
            assignmentId: assignmentDoc.id,
            workerId: a.workerId ?? null,
            eppItemId: a.eppItemId ?? null,
            expiresAt: a.expiresAt,
          },
        },
      );
      if (findingCreated) findingsCreated += 1;

      if (claimOutcome === 'claimed') {
        // Deterministic in-app notification doc so retries never duplicate UI alerts.
        await db
          .collection('projects')
          .doc(projectId)
          .collection('notifications')
          .doc(findingId)
          .set(
            {
              kind: 'ppe.expired',
              createdAt: nowIso,
              read: false,
              title: 'EPP vencido',
              body: `Vence el EPP "${a.eppItemName ?? 'sin nombre'}" para ${a.workerName ?? a.workerId ?? 'un trabajador'}.`,
              assignmentId: assignmentDoc.id,
              workerId: a.workerId ?? null,
              eppItemId: a.eppItemId ?? null,
            },
            { merge: true },
          );

        // Notify supervisors BEFORE flipping status so a crash or total FCM
        // outage leaves the assignment `active` for the next sweep to retry.
        try {
          const pushResult = await notifySupervisors({
            projectId,
            payload: {
              title: 'EPP vencido',
              body: `${a.eppItemName ?? 'EPP'} para ${a.workerName ?? a.workerId ?? 'trabajador'} venció el ${a.expiresAt}.`,
              data: {
                kind: 'ppe.expired',
                assignmentId: assignmentDoc.id,
                workerId: a.workerId ?? '',
              },
            },
            db,
            messaging,
          });
          if (pushResult.failed > 0 && pushResult.notified === 0) {
            logger.warn('ppe_expiry.notify_all_failed', {
              assignmentId: assignmentDoc.id,
              failed: pushResult.failed,
            });
            continue;
          }
          notified += pushResult.notified;
        } catch (err) {
          logger.warn('ppe_expiry.notify_failed', {
            assignmentId: assignmentDoc.id,
            err: String(err),
          });
          continue;
        }

        await markEscalationDelivered(markerRef, markerPayload, now);
      }

      // Flip status only after delivery is recorded (or on crash-recovery when
      // claimOutcome === 'already-delivered' before the previous flip committed).
      await assignmentDoc.ref.update({
        status: 'expired',
        expiredDetectedAt: nowIso,
      });
      expired += 1;

      // Fase 3 (2026-12-27) — emitir el nodo `epp-replacement-due` al grafo.
      // Va ANTES del audit_logs para que la auditoría registre la mutación ya
      // hecha (CLAUDE.md #3). Best-effort y fault-isolated: el assignment ya
      // quedó `expired` y el finding ya se creó — un fallo del grafo no puede
      // revertir eso ni bloquear el audit. El reapeo es idempotente (sólo
      // `active` → `expired`), así que el nodo se emite una vez por assignment.
      try {
        const zkNodePayload: RiskNodePayload = {
          title: `EPP vencido: ${itemLabel}`,
          description:
            `El EPP "${itemLabel}" asignado a ${workerLabel} venció el ` +
            `${formatDateCl(a.expiresAt)}. Reemplazar o recertificar el equipo ` +
            `y registrar la nueva entrega al trabajador.`,
          type: 'epp-replacement-due',
          severity:
            a.criticality === 'high' || a.criticality === 'critical'
              ? 'high'
              : 'medium',
          metadata: {
            assignmentId: assignmentDoc.id,
            workerId: a.workerId ?? null,
            eppItemId: a.eppItemId ?? null,
            eppItemName: a.eppItemName ?? null,
            expiresAt: a.expiresAt,
            expiredDetectedAt: nowIso,
          },
          connections: [],
          references: [],
        };
        await serverWriteNodes(
          [zkNodePayload],
          { projectId },
          { createdBy: 'system', createdByEmail: null },
        );
      } catch (zkErr) {
        logger.warn?.('checkExpiredPpe.zk_node_write_failed', {
          projectId,
          assignmentId: assignmentDoc.id,
          err: String(zkErr),
        });
      }

      // Audit row — server-stamped, no req context here so we mirror the
      // `khipu_ipn_completed` audit shape (userId/email null, projectId set).
      await db.collection('audit_logs').add({
        action: 'ppe.expired',
        module: 'epp',
        details: {
          projectId,
          assignmentId: assignmentDoc.id,
          workerId: a.workerId ?? null,
          eppItemId: a.eppItemId ?? null,
          eppItemName: a.eppItemName ?? null,
          expiresAt: a.expiresAt,
          findingId,
          findingCreated,
        },
        userId: null,
        userEmail: null,
        projectId,
        timestamp: nowIso,
      });
        }

        if (assignSnap.docs.length < assignmentLimit) break;
        const lastAssignment = assignSnap.docs[assignSnap.docs.length - 1];
        assignmentQuery = db
          .collection('projects')
          .doc(projectId)
          .collection('epp_assignments')
          .where('status', '==', 'active')
          .orderBy('__name__')
          .startAfter(lastAssignment)
          .limit(assignmentLimit);
      }
    }

    if (projectsSnap.docs.length < projectLimit) break;
    const lastProject = projectsSnap.docs[projectsSnap.docs.length - 1];
    projectQuery = db.collection('projects').orderBy('__name__').startAfter(lastProject).limit(projectLimit);
  }

  return { scanned, expired, notified, findingsCreated };
}

// SPDX-License-Identifier: MIT
//
// Bucket K.3 — HTTP wrapper for the overdue-maintenance reaper.
//
// Mount point (added in server.ts):
//   app.use('/api/maintenance', maintenanceRouter);
//
// The single endpoint is meant to be invoked by Cloud Scheduler on a
// ~1 h cadence:
//
//   POST /api/maintenance/check-overdue
//
// Auth model: Cloud Scheduler hits this with an OIDC token; we rely on
// IAP / Cloud Run service-to-service IAM rather than a per-user Firebase
// JWT. Inside the cluster the path is unauthenticated by default — if
// you mount it on the public ingress, gate it behind `verifyAuth` and
// an admin role check (mirrors `routes/admin.ts`).
//
// The handler is intentionally thin: it delegates to the pure job in
// `jobs/checkOverdueMaintenance.ts` and surfaces its counts in JSON.

import { Router } from "express";
import { logger } from "../../utils/logger.js";
import { captureRouteError } from "../middleware/captureRouteError.js";
import { auditServerEvent } from "../middleware/auditLog.js";
import { checkOverdueMaintenance } from "../jobs/checkOverdueMaintenance.js";
import { checkExpiredPpe } from "../jobs/checkExpiredPpe.js";
// Phase 5 arista A3 (2026-06) — brigade resource expiry reaper. Mirrors the
// PPE step: expired extintores/DEA/botiquines now materialise a corrective
// finding in projects/{pid}/findings instead of relying on a human opening
// the readiness report.
import { checkExpiredBrigadeResources } from "../jobs/checkExpiredBrigadeResources.js";
import { sendSusesoReminders } from "../jobs/sendSusesoReminders.js";
// B5/B15 (2026-06-11) — DTE issue queue drain. Failed post-payment DTE
// emissions (PSE down) persist to `dte_issue_queue`; this step retries them
// with the dteIssueQueue backoff ladder. Mirrors the PPE step: independent,
// idempotent, fault-isolated. No-op (gateClosed) while DTE_AUTO_ISSUE!='true'.
import {
  runDteIssueQueueDrain,
  type DteIssueQueueDrainResult,
} from "../jobs/runDteIssueQueueDrain.js";
import {
  sendToProjectSupervisors,
  PRAEVENTIO_EMERGENCY_CHANNEL_ID,
} from "./emergency.js";
import { verifySchedulerToken } from "../middleware/verifySchedulerToken.js";
// Sprint 29 Bucket DD F-E — predictive×calendar pre-warn cron.
import {
  runCalendarPreWarnCron,
  type UpcomingTask,
} from "../../services/predictiveAlerts/calendarPreWarn.js";
import { maintenanceTaskHazardTags } from "../../services/predictiveAlerts/maintenanceTaskHazards.js";
import type { MaintenanceTask } from "../../services/maintenance/maintenanceScheduler.js";
// Sprint 56 follow-up — resilience health alert cron.
import { runResilienceHealthAlertCron } from "../jobs/runResilienceHealthAlert.js";
import { fcmAdapter } from "../../services/notifications/fcmAdapter.js";
import { pruneFcmTokens } from "../../services/notifications/pruneFcmTokens.js";
// Sprint E backend debt (2026-05-16) — B2D MRR monthly snapshot.
import { runB2dMrrSnapshot } from "../jobs/runB2dMrrSnapshot.js";
import { runRetentionSweep } from "../jobs/runRetentionSweep.js";
// Plan v2 Bloque A20 — wire critical safety cron: lone-worker escalation.
import { runLoneWorkerEscalationCron } from "../jobs/runLoneWorkerEscalation.js";
import type { EscalationDecision } from "../../services/loneWorker/loneWorkerService.js";
// OLA 1 C5 (2026-06-14) — route a lone-worker escalation to the NEAREST DEA.
import { nearestDeaForProject } from "../../services/dea/nearestDeaForProject.js";
// OLA 1 — man-down graduated escalation cron.
import {
  runManDownEscalationCron,
  type ManDownEscalationInfo,
} from "../jobs/runManDownEscalation.js";
// Plan v2 Bloque F6 — wire 3 jobs implementados pero no montados (Sprint 39).
import { runExceptionAutoExpire } from "../jobs/runExceptionAutoExpire.js";
import { runWorkPermitAutoExpire } from "../jobs/runWorkPermitAutoExpire.js";
import { runLegalCalendarReminders } from "../jobs/runLegalCalendarReminders.js";
import { runLegalObligationReconcile } from "../jobs/runLegalObligationReconcile.js";
import { runUfRateRefresh } from "../jobs/runUfRateRefresh.js";
import {
  iterateAllProjects,
  resolveProjectMemberTokens,
  LONE_WORKER_ROLE_BUCKETS,
} from "../services/projectTokens.js";
import { sendMulticastChunked } from "../utils/fcmMulticast.js";
// Dimension D pipelines (2026-06-22).
import { runContractorRankingSnapshot } from "../jobs/runContractorRankingSnapshot.js";
import { runComplianceSnapshot } from "../jobs/runComplianceSnapshot.js";
import { runSloMetricsRefresh } from "../jobs/runSloMetricsRefresh.js";

import { getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { getStorage } from 'firebase-admin/storage';
import { getAuth } from 'firebase-admin/auth';

const admin = {
  get apps() { return getApps(); },
  messaging: (...args: Parameters<typeof getMessaging>) => getMessaging(...args),
  storage: (...args: Parameters<typeof getStorage>) => getStorage(...args),
  firestore: (...args: Parameters<typeof getFirestore>) => getFirestore(...args),
  auth: (...args: Parameters<typeof getAuth>) => getAuth(...args),
};

const PROJECT_PAGE_SIZE = 500;

const router = Router();

router.post("/check-overdue", verifySchedulerToken, async (_req, res) => {
  const start = Date.now();
  try {
    const maintenance = await checkOverdueMaintenance();
    let ppe: {
      scanned: number;
      expired: number;
      notified: number;
      findingsCreated: number;
    } = {
      scanned: 0,
      expired: 0,
      notified: 0,
      findingsCreated: 0,
    };
    try {
      ppe = await checkExpiredPpe({
        notifySupervisors: ({ projectId, payload, db, messaging }) =>
          sendToProjectSupervisors(projectId, payload, db, messaging),
      });
    } catch (ppeErr) {
      logger.error("[maintenance] check-expired-ppe failed", ppeErr);
      captureRouteError(ppeErr, "maintenance.check-expired-ppe");
    }
    let brigadeResources: {
      scanned: number;
      expired: number;
      notified: number;
      findingsCreated: number;
    } = {
      scanned: 0,
      expired: 0,
      notified: 0,
      findingsCreated: 0,
    };
    try {
      brigadeResources = await checkExpiredBrigadeResources({
        notifySupervisors: ({ projectId, payload, db, messaging }) =>
          sendToProjectSupervisors(projectId, payload, db, messaging),
      });
    } catch (brigadeErr) {
      logger.error(
        "[maintenance] check-expired-brigade-resources failed",
        brigadeErr,
      );
      captureRouteError(
        brigadeErr,
        "maintenance.check-expired-brigade-resources",
      );
    }
    let susesoReminders: Awaited<ReturnType<typeof sendSusesoReminders>> = {
      scanned: 0,
      remindedTotal: 0,
      escalations: { green: 0, yellow: 0, orange: 0, red: 0, overdue: 0 },
    };
    try {
      susesoReminders = await sendSusesoReminders();
    } catch (susesoErr) {
      logger.error("[maintenance] suseso-reminders failed", susesoErr);
      captureRouteError(susesoErr, "maintenance.suseso-reminders");
    }
    let dteQueue: DteIssueQueueDrainResult = {
      gateClosed: false,
      scanned: 0,
      attempted: 0,
      issued: 0,
      retried: 0,
      permanentFailures: 0,
      skippedNotDue: 0,
      skippedLeased: 0,
      reclaimedFromStale: 0,
      legacyStuck: 0,
      completionLost: 0,
      errors: 0,
    };
    try {
      dteQueue = await runDteIssueQueueDrain();
    } catch (dteErr) {
      logger.error("[maintenance] dte-issue-queue-drain failed", dteErr);
      captureRouteError(dteErr, "maintenance.dte-issue-queue-drain");
    }
    let calendarPreWarn: { scanned: number; warned: number; errors: number } = {
      scanned: 0,
      warned: 0,
      errors: 0,
    };
    try {
      const db = getFirestore();
      const preWarnResult = await runCalendarPreWarnCron({
        loadProjects: async () => {
          const out: Array<{ id: string; gerenteUid?: string }> = [];
          await iterateAllProjects(db, PROJECT_PAGE_SIZE, async (doc) => {
            const data = doc.data();
            out.push({
              id: doc.id,
              gerenteUid:
                typeof data.gerenteUid === "string"
                  ? data.gerenteUid
                  : undefined,
            });
          });
          return out;
        },
        loadTasksForProject: async (projectId: string) => {
          const projectSnap = await db
            .collection("projects")
            .doc(projectId)
            .get();
          if (!projectSnap.exists) return [];
          const tenantId =
            (projectSnap.data()?.tenantId as string | undefined) ?? "";
          if (!tenantId) return [];
          const taskSnap = await db
            .collection(
              `tenants/${tenantId}/projects/${projectId}/maintenance_tasks`,
            )
            .where("status", "in", ["scheduled", "in_progress"])
            .limit(500)
            .get();
          const tasks: UpcomingTask[] = [];
          for (const taskDoc of taskSnap.docs) {
            const raw = taskDoc.data() as MaintenanceTask;
            const hazards = maintenanceTaskHazardTags(raw);
            if (hazards.length === 0) continue;
            tasks.push({
              id: raw.id || taskDoc.id,
              title: `Mantenimiento ${raw.equipmentType} (${raw.equipmentId})`,
              supervisorUid:
                typeof raw.createdBy === "string" && raw.createdBy !== "system"
                  ? raw.createdBy
                  : undefined,
              hazardTags: hazards,
              scheduledAt: raw.dueAtIso,
            });
          }
          return tasks;
        },
        getWeatherForTask: async () => ({}),
        getSeismicForProject: async () => ({}),
        daysOfRisk: () => 1,
        dispatchPush: async () => ({ ok: false }),
        dispatchEmail: async () => ({ ok: false }),
        createCalendarEvent: async () => ({ id: null }),
        alreadyWarned: async () => false,
        markWarned: async () => undefined,
      });
      calendarPreWarn = {
        scanned: preWarnResult.scanned,
        warned: preWarnResult.warned,
        errors: preWarnResult.perProject.filter(
          (p) => p.result.warnings.length === 0 && p.result.scanned === 0,
        ).length,
      };
    } catch (preWarnErr) {
      logger.error("[maintenance] calendar-prewarn failed", preWarnErr);
      captureRouteError(preWarnErr, "maintenance.calendar-prewarn");
    }
    let resilienceHealth: {
      status: string;
      alertFired: boolean;
      reportPersisted: boolean;
    } = {
      status: "unknown",
      alertFired: false,
      reportPersisted: false,
    };
    try {
      const db = getFirestore();
      const healthResult = await runResilienceHealthAlertCron({
        db,
        checkers: {
          firestore: async () => {
            try {
              await db.collection("_health").doc("ping").get();
              return {
                id: "firestore",
                status: "healthy",
                detail: "Firestore reachable (ping doc OK).",
              };
            } catch (err) {
              return {
                id: "firestore",
                status: "critical",
                detail: "Firestore read failed.",
                error: err instanceof Error ? err.message : String(err),
              };
            }
          },
          network: async () => ({
            id: "network",
            status: "healthy",
            detail: "Server-side cron running → network up.",
          }),
        },
        checkerTimeoutMs: 4_000,
        overallPolicy: "strict",
        notifyOps: async (report) => {
          let adminTokens: string[] = [];
          try {
            const snap = await db
              .collection("users")
              .where("role", "==", "admin")
              .limit(100)
              .get();
            for (const doc of snap.docs) {
              const data = doc.data() as { fcmTokens?: string[] };
              if (Array.isArray(data.fcmTokens)) {
                adminTokens.push(
                  ...data.fcmTokens.filter((t) => typeof t === "string" && t),
                );
              }
            }
            adminTokens = Array.from(new Set(adminTokens));
          } catch (e) {
            logger.warn(
              "[maintenance] resilience-health admin token query failed",
              {
                err: String(e),
              },
            );
          }
          if (adminTokens.length === 0) {
            logger.warn(
              "[maintenance] resilience-health: critical pero NO hay admin tokens — alert no se envía",
            );
            return;
          }
          const criticalSubsystems = report.subsystems
            .filter((s) => s.status === "critical")
            .map((s) => s.id)
            .join(", ");
          const sendResult = await fcmAdapter.sendToTokens(adminTokens, {
            title: "⚠️ Praeventio: subsistema crítico",
            body: `Estado: critical. Subsistemas: ${criticalSubsystems || "n/a"}`,
            data: {
              kind: "resilience_health_alert",
              overallStatus: report.overallStatus,
              criticalSubsystems: criticalSubsystems,
              generatedAt: report.generatedAt,
            },
          });
          await pruneFcmTokens(getFirestore(), sendResult.invalidTokens);
        },
      });
      resilienceHealth = {
        status: healthResult.overallStatus,
        alertFired: healthResult.alertFired,
        reportPersisted: healthResult.reportPersisted,
      };
    } catch (healthErr) {
      logger.error("[maintenance] resilience-health failed", healthErr);
      captureRouteError(healthErr, "maintenance.resilience-health");
    }
    const tookMs = Date.now() - start;
    logger.info("[maintenance] check-overdue done", {
      ...maintenance,
      ppe,
      brigadeResources,
      susesoReminders,
      dteQueue,
      calendarPreWarn,
      resilienceHealth,
      tookMs,
    });
    return res.status(200).json({
      ok: true,
      ...maintenance,
      ppe,
      brigadeResources,
      susesoReminders,
      dteQueue,
      calendarPreWarn,
      resilienceHealth,
      tookMs,
    });
  } catch (err) {
    logger.error("[maintenance] check-overdue failed", err);
    captureRouteError(err, "maintenance.check-overdue");
    return res.status(500).json({
      ok: false,
      error: "internal_error",
      message: "check-overdue failed",
    });
  }
});

router.post(
  "/run-dte-issue-queue-drain",
  verifySchedulerToken,
  async (_req, res) => {
    const start = Date.now();
    try {
      const result = await runDteIssueQueueDrain();
      logger.info("[maintenance] dedicated dte-issue-queue-drain done", {
        ...result,
        tookMs: Date.now() - start,
      });
      return res.status(200).json({
        ok: true,
        ...result,
        tookMs: Date.now() - start,
      });
    } catch (err) {
      logger.error("[maintenance] dedicated dte-issue-queue-drain failed", err);
      captureRouteError(err, "maintenance.dedicated-dte-issue-queue-drain");
      return res.status(500).json({
        ok: false,
        error: "internal_error",
        message: "dte-issue-queue-drain failed",
      });
    }
  },
);

router.post(
  "/run-check-expired-brigade-resources",
  verifySchedulerToken,
  async (_req, res) => {
    const start = Date.now();
    try {
      const result = await checkExpiredBrigadeResources({
        notifySupervisors: ({ projectId, payload, db, messaging }) =>
          sendToProjectSupervisors(projectId, payload, db, messaging),
      });
      logger.info(
        "[maintenance] dedicated check-expired-brigade-resources done",
        {
          ...result,
          tookMs: Date.now() - start,
        },
      );
      return res.status(200).json({
        ok: true,
        ...result,
        tookMs: Date.now() - start,
      });
    } catch (err) {
      logger.error(
        "[maintenance] dedicated check-expired-brigade-resources failed",
        err,
      );
      captureRouteError(
        err,
        "maintenance.dedicated-check-expired-brigade-resources",
      );
      return res.status(500).json({
        ok: false,
        error: "internal_error",
        message: "check-expired-brigade-resources failed",
      });
    }
  },
);

router.post(
  "/run-b2d-mrr-snapshot",
  verifySchedulerToken,
  async (_req, res) => {
    const start = Date.now();
    try {
      const db = getFirestore();
      const result = await runB2dMrrSnapshot({ db });
      logger.info("[maintenance] b2d-mrr-snapshot done", {
        monthKey: result.monthKey,
        created: result.created,
        mrr: result.snapshot.mrr,
        arr: result.snapshot.arr,
        tookMs: Date.now() - start,
      });
      return res.status(200).json({
        ok: true,
        monthKey: result.monthKey,
        created: result.created,
        mrr: result.snapshot.mrr,
        arr: result.snapshot.arr,
        customersActive: result.snapshot.customersActive,
        tookMs: Date.now() - start,
      });
    } catch (err) {
      logger.error("[maintenance] b2d-mrr-snapshot failed", err);
      captureRouteError(err, "maintenance.b2d-mrr-snapshot");
      return res.status(500).json({
        ok: false,
        error: "internal_error",
        message: "b2d-mrr-snapshot failed",
      });
    }
  },
);

router.post("/run-retention-sweep", verifySchedulerToken, async (_req, res) => {
  const start = Date.now();
  try {
    const db = getFirestore();
    const result = await runRetentionSweep({ db });
    logger.info("[maintenance] retention-sweep done", {
      runId: result.runId,
      totalDocs: result.totalDocs,
      archived: result.archived,
      purged: result.purged,
      auditLogLeftAlone: result.auditLogLeftAlone,
      tookMs: Date.now() - start,
    });
    return res.status(200).json({
      ok: true,
      runId: result.runId,
      totalDocs: result.totalDocs,
      counts: result.counts,
      archived: result.archived,
      purged: result.purged,
      auditLogLeftAlone: result.auditLogLeftAlone,
      tookMs: Date.now() - start,
    });
  } catch (err) {
    logger.error("[maintenance] retention-sweep failed", err);
    captureRouteError(err, "maintenance.retention-sweep");
    return res.status(500).json({
      ok: false,
      error: "internal_error",
      message: "retention-sweep failed",
    });
  }
});

router.post(
  "/run-lone-worker-escalation",
  verifySchedulerToken,
  async (req, res) => {
    if (req.query.schedulerProbe === "1") {
      return res.status(200).json({ ok: true, probe: true });
    }
    const start = Date.now();
    try {
      const db = getFirestore();
      const messaging = getMessaging();

      const aggregated = {
        projectsScanned: 0,
        sessionsScanned: 0,
        escalationsEmitted: 0,
        escalationsSkippedIdempotent: 0,
        byLevel: { supervisor: 0, brigade: 0, emergency_services: 0 },
        errors: 0,
        notifications: {
          attempted: 0,
          delivered: 0,
          failed: 0,
          chunks: 0,
          chunkErrors: 0,
        },
      };

      const perProject = async (
        projectDoc: FirebaseFirestore.QueryDocumentSnapshot,
      ): Promise<void> => {
        const projectId = projectDoc.id;
        aggregated.projectsScanned += 1;
        const tenantId =
          (projectDoc.data() as { tenantId?: string }).tenantId ?? projectId;

        const nearestDeaFor = async (loc: {
          lat: number;
          lng: number;
        }): Promise<{
          location: string;
          distanceM: number;
          coords?: { lat: number; lng: number };
        } | null> => {
          try {
            return await nearestDeaForProject(
              db as unknown as Parameters<typeof nearestDeaForProject>[0],
              tenantId,
              projectId,
              loc,
            );
          } catch (err) {
            logger.warn("[maintenance] lone-worker nearest-DEA lookup failed", {
              projectId,
              err: String(err),
            });
            return null;
          }
        };

        const notifyForLevel = async (
          sessionId: string,
          decision: EscalationDecision,
          title: string,
          bodyPrefix: string,
        ): Promise<void> => {
          const roles = LONE_WORKER_ROLE_BUCKETS[decision.level];
          const { tokens } = await resolveProjectMemberTokens(
            projectId,
            roles,
            db,
          );
          if (tokens.length === 0) {
            logger.warn(
              "[maintenance] lone-worker no tokens for project/level",
              {
                projectId,
                sessionId,
                level: decision.level,
              },
            );
            throw new Error(
              `no_recipients_for_level: project=${projectId} level=${decision.level}`,
            );
          }
          const deaData: Record<string, string> = {};
          if (decision.lastKnownLocation) {
            const near = await nearestDeaFor(decision.lastKnownLocation);
            if (near) {
              deaData.nearestDeaLocation = near.location;
              deaData.nearestDeaDistanceM = String(Math.round(near.distanceM));
              if (near.coords) {
                deaData.nearestDeaLat = String(near.coords.lat);
                deaData.nearestDeaLng = String(near.coords.lng);
              }
            }
          }
          const result = await sendMulticastChunked(messaging, tokens, {
            notification: {
              title,
              body: `${bodyPrefix} (sesión ${sessionId}, proyecto ${projectId}).`,
            },
            data: {
              kind: "lone_worker_escalation",
              sessionId,
              projectId,
              level: decision.level,
              message: decision.message,
              triggeredAt: decision.triggeredAt,
              ...(decision.lastKnownLocation
                ? {
                    lat: String(decision.lastKnownLocation.lat),
                    lng: String(decision.lastKnownLocation.lng),
                    locAt: decision.lastKnownLocation.at,
                  }
                : {}),
              ...deaData,
            },
            android: {
              priority: "high",
              notification: {
                channelId: PRAEVENTIO_EMERGENCY_CHANNEL_ID,
                sound: "default",
              },
            },
            apns: { headers: { "apns-priority": "10" } },
          });
          aggregated.notifications.attempted += result.attempted;
          aggregated.notifications.delivered += result.successCount;
          aggregated.notifications.failed += result.failureCount;
          aggregated.notifications.chunks += result.chunkCount;
          aggregated.notifications.chunkErrors += result.errorCount;
          if (
            result.errorCount > 0 ||
            (result.attempted > 0 && result.successCount === 0)
          ) {
            throw new Error(
              `fcm_multicast_no_delivery: chunks=${result.errorCount}/${result.chunkCount} ` +
                `(attempted=${result.attempted}, delivered=${result.successCount}, ` +
                `failed=${result.failureCount})`,
            );
          }
        };

        await runLoneWorkerEscalationCron({
          db,
          collectionPath: `projects/${projectId}/lone_worker_sessions`,
          notifySupervisor: (sessionId, decision) =>
            notifyForLevel(
              sessionId,
              decision,
              "Trabajador solo — revisar check-in",
              "Sin check-in dentro del intervalo",
            ),
          notifyBrigade: (sessionId, decision) =>
            notifyForLevel(
              sessionId,
              decision,
              "⚠️ Trabajador solo — sin check-in prolongado",
              "Activar brigada — revisión presencial",
            ),
          notifyEmergency: (sessionId, decision) =>
            notifyForLevel(
              sessionId,
              decision,
              "🚨 Trabajador solo — solicitó ayuda",
              "EMERGENCIA — coordinar servicios externos",
            ),
        }).then(
          (r) => {
            aggregated.sessionsScanned += r.sessionsScanned;
            aggregated.escalationsEmitted += r.escalationsEmitted;
            aggregated.escalationsSkippedIdempotent +=
              r.escalationsSkippedIdempotent;
            aggregated.byLevel.supervisor += r.byLevel.supervisor;
            aggregated.byLevel.brigade += r.byLevel.brigade;
            aggregated.byLevel.emergency_services +=
              r.byLevel.emergency_services;
            aggregated.errors += r.errors;
          },
          (err) => {
            logger.error("[maintenance] lone-worker per-project failed", {
              projectId,
              err: String(err),
            });
            captureRouteError(
              err,
              "maintenance.lone-worker-escalation.project",
              {
                projectId,
              },
            );
            aggregated.errors += 1;
          },
        );
      };

      await iterateAllProjects(db, PROJECT_PAGE_SIZE, perProject);

      logger.info("[maintenance] lone-worker-escalation done", {
        ...aggregated,
        tookMs: Date.now() - start,
      });
      return res.status(200).json({
        ok: true,
        ...aggregated,
        tookMs: Date.now() - start,
      });
    } catch (err) {
      logger.error("[maintenance] lone-worker-escalation failed", err);
      captureRouteError(err, "maintenance.lone-worker-escalation");
      return res.status(500).json({
        ok: false,
        error: "internal_error",
        message: "lone-worker-escalation failed",
      });
    }
  },
);

router.post(
  "/run-man-down-escalation",
  verifySchedulerToken,
  async (req, res) => {
    if (req.query.schedulerProbe === "1") {
      return res.status(200).json({ ok: true, probe: true });
    }
    const start = Date.now();
    try {
      const db = getFirestore();
      const messaging = getMessaging();

      const aggregated = {
        projectsScanned: 0,
        eventsScanned: 0,
        escalationsEmitted: 0,
        escalationsSkippedIdempotent: 0,
        byLevel: { supervisor: 0, brigade: 0, emergency_services: 0 },
        errors: 0,
        notifications: {
          attempted: 0,
          delivered: 0,
          failed: 0,
          chunks: 0,
          chunkErrors: 0,
        },
      };

      const titleForLevel = (level: ManDownEscalationInfo["level"]): string => {
        switch (level) {
          case "supervisor":
            return "🟠 Hombre caído — alerta supervisor";
          case "brigade":
            return "⚠️ Hombre caído sin confirmación — activar brigada";
          case "emergency_services":
            return "🚨 Hombre caído — PROTOCOLO EMERGENCIA";
        }
      };

      const perProject = async (
        projectDoc: FirebaseFirestore.QueryDocumentSnapshot,
      ): Promise<void> => {
        const projectId = projectDoc.id;
        aggregated.projectsScanned += 1;

        const notify = async (info: ManDownEscalationInfo): Promise<void> => {
          const roles = LONE_WORKER_ROLE_BUCKETS[info.level];
          const { tokens } = await resolveProjectMemberTokens(
            projectId,
            roles,
            db,
          );
          if (tokens.length === 0) {
            logger.warn("[maintenance] man-down no tokens for project/level", {
              projectId,
              eventId: info.eventId,
              level: info.level,
            });
            throw new Error(
              `no_recipients_for_level: project=${projectId} level=${info.level}`,
            );
          }
          const result = await sendMulticastChunked(messaging, tokens, {
            notification: {
              title: titleForLevel(info.level),
              body: `${info.message} (proyecto ${projectId}).`,
            },
            data: {
              kind: "man_down_escalation",
              eventId: info.eventId,
              projectId,
              level: info.level,
              workerId: info.workerId,
              message: info.message,
              triggeredAt: info.triggeredAtIso,
              ...(info.location
                ? {
                    lat: String(info.location.lat),
                    lng: String(info.location.lng),
                  }
                : {}),
            },
            android: {
              priority: "high",
              notification: {
                channelId: PRAEVENTIO_EMERGENCY_CHANNEL_ID,
                sound: "default",
              },
            },
            apns: { headers: { "apns-priority": "10" } },
          });
          aggregated.notifications.attempted += result.attempted;
          aggregated.notifications.delivered += result.successCount;
          aggregated.notifications.failed += result.failureCount;
          aggregated.notifications.chunks += result.chunkCount;
          aggregated.notifications.chunkErrors += result.errorCount;
          if (
            result.errorCount > 0 ||
            (result.attempted > 0 && result.successCount === 0)
          ) {
            throw new Error(
              `fcm_multicast_no_delivery: chunks=${result.errorCount}/${result.chunkCount} ` +
                `(attempted=${result.attempted}, delivered=${result.successCount}, ` +
                `failed=${result.failureCount})`,
            );
          }
          try {
            await db.collection("audit_logs").add({
              action: "man_down.escalation_emitted",
              module: "man_down",
              userId: null,
              userEmail: null,
              projectId,
              eventId: info.eventId,
              level: info.level,
              workerId: info.workerId,
              triggeredAt: info.triggeredAtIso,
              recipientsAttempted: result.attempted,
              recipientsDelivered: result.successCount,
              source: "cron.run-man-down-escalation",
              createdAt: new Date().toISOString(),
            });
          } catch (auditErr) {
            logger.error("audit_event_failed", {
              context: "man_down_escalation",
              projectId,
              eventId: info.eventId,
              level: info.level,
              err: String(auditErr),
            });
            captureRouteError(
              auditErr,
              "maintenance.man-down-escalation.audit",
              {
                projectId,
              },
            );
          }
        };

        await runManDownEscalationCron({
          db,
          collectionPath: `projects/${projectId}/mandown_events`,
          notify,
        }).then(
          (r) => {
            aggregated.eventsScanned += r.eventsScanned;
            aggregated.escalationsEmitted += r.escalationsEmitted;
            aggregated.escalationsSkippedIdempotent +=
              r.escalationsSkippedIdempotent;
            aggregated.byLevel.supervisor += r.byLevel.supervisor;
            aggregated.byLevel.brigade += r.byLevel.brigade;
            aggregated.byLevel.emergency_services +=
              r.byLevel.emergency_services;
            aggregated.errors += r.errors;
            if (r.errors > 0) {
              captureRouteError(
                new Error(`man_down_cron_soft_errors: ${r.errors}`),
                "maintenance.man-down-escalation.softErrors",
                { projectId, eventsScanned: r.eventsScanned },
              );
            }
          },
          (err) => {
            logger.error("[maintenance] man-down per-project failed", {
              projectId,
              err: String(err),
            });
            captureRouteError(err, "maintenance.man-down-escalation.project", {
              projectId,
            });
            aggregated.errors += 1;
          },
        );
      };

      await iterateAllProjects(db, PROJECT_PAGE_SIZE, perProject);

      logger.info("[maintenance] man-down-escalation done", {
        ...aggregated,
        tookMs: Date.now() - start,
      });
      return res.status(200).json({
        ok: true,
        ...aggregated,
        tookMs: Date.now() - start,
      });
    } catch (err) {
      logger.error("[maintenance] man-down-escalation failed", err);
      captureRouteError(err, "maintenance.man-down-escalation");
      return res.status(500).json({
        ok: false,
        error: "internal_error",
        message: "man-down-escalation failed",
      });
    }
  },
);

router.post(
  "/run-daily-housekeeping",
  verifySchedulerToken,
  async (req, res) => {
    const start = Date.now();
    try {
      const db = getFirestore();
      const messaging = getMessaging();

      const exceptions = { scanned: 0, expired: 0, errors: 0 };
      const workPermits = { scanned: 0, expired: 0, errors: 0 };
      const legalReminders = {
        scanned: 0,
        remindersEmitted: 0,
        skipped: 0,
        errors: 0,
        notifications: {
          attempted: 0,
          delivered: 0,
          failed: 0,
          chunks: 0,
          chunkErrors: 0,
        },
      };
      const legalReconcile = {
        projectsReconciled: 0,
        obligationsCreated: 0,
        errors: 0,
      };
      let projectsScanned = 0;
      const responsibleRoles = LONE_WORKER_ROLE_BUCKETS.supervisor;

      const perProject = async (
        projectDoc: FirebaseFirestore.QueryDocumentSnapshot,
      ): Promise<void> => {
        const projectId = projectDoc.id;
        projectsScanned += 1;

        try {
          const r = await runExceptionAutoExpire({
            db,
            collectionPath: `projects/${projectId}/exceptions`,
          });
          exceptions.scanned += r.scanned;
          exceptions.expired += r.expired;
          exceptions.errors += r.errors;
        } catch (err) {
          logger.error("[maintenance] exception-auto-expire failed", {
            projectId,
            err: String(err),
          });
          captureRouteError(err, "maintenance.exception-auto-expire", {
            projectId,
          });
          exceptions.errors += 1;
        }

        const projectData = projectDoc.data() as { tenantId?: unknown };
        const rawTenantId = projectData?.tenantId;
        const tenantId =
          typeof rawTenantId === "string" && rawTenantId.trim().length > 0
            ? rawTenantId.trim()
            : projectId;

        try {
          const collectionPath = `tenants/${tenantId}/projects/${projectId}/work_permits`;
          const r = await runWorkPermitAutoExpire({
            db,
            collectionPath,
            // Audit-2026-08-31: durable in-app notification per expired permit
            // (mirrors checkExpiredPpe.ts projects/{pid}/notifications pattern).
            notifyExpired: async (docId, doc) => {
              await db
                .collection("projects")
                .doc(projectId)
                .collection("notifications")
                .add({
                  kind: "work_permit.expired",
                  createdAt: new Date().toISOString(),
                  read: false,
                  title: "Permiso de trabajo vencido",
                  body: `El permiso ${docId}${doc.kind ? ` (${doc.kind})` : ""} venció.`,
                  permitId: docId,
                  workerUid: doc?.workerUid ?? null,
                });
            },
          });
          workPermits.scanned += r.scanned;
          workPermits.expired += r.expired;
          workPermits.errors += r.errors;

          // Audit-2026-08-31: emit system-actor audit trail whenever at least
          // one work permit transitions to expired (mirrors legalReconcile).
          if (r.expired > 0) {
            try {
              await auditServerEvent(
                req,
                "work_permits.auto_expired",
                "workPermits",
                {
                  projectId,
                  tenantId,
                  collectionPath,
                  scanned: r.scanned,
                  expired: r.expired,
                  errors: r.errors,
                  source: "housekeeping-cron",
                },
                {
                  projectId,
                  actorOverride: {
                    uid: "system:work-permit-auto-expire",
                    email: null,
                  },
                },
              );
            } catch (auditErr) {
              logger.warn?.("[maintenance] work-permit-auto-expire audit failed", {
                projectId,
                err: String(auditErr),
              });
            }
          }
        } catch (err) {
          logger.error("[maintenance] work-permit-auto-expire failed", {
            projectId,
            err: String(err),
          });
          captureRouteError(err, "maintenance.work-permit-auto-expire", {
            projectId,
          });
          workPermits.errors += 1;
        }

        try {
          const rec = await runLegalObligationReconcile({ db, projectId });
          if (rec.created.length > 0) {
            legalReconcile.projectsReconciled += 1;
            legalReconcile.obligationsCreated += rec.created.length;
            try {
              await auditServerEvent(
                req,
                "legal.obligationsReconciled",
                "legal",
                {
                  projectId,
                  created: rec.created,
                  source: "daily-housekeeping",
                },
                {
                  projectId,
                  actorOverride: {
                    uid: "system:legal-reconcile-cron",
                    email: null,
                  },
                },
              );
            } catch (auditErr) {
              logger.error(
                "[maintenance] legal-reconcile audit failed",
                auditErr,
                { projectId },
              );
              captureRouteError(auditErr, "maintenance.legal-reconcile-audit", {
                projectId,
              });
            }
          }
        } catch (err) {
          logger.error("[maintenance] legal-obligation-reconcile failed", err, {
            projectId,
          });
          captureRouteError(err, "maintenance.legal-obligation-reconcile", {
            projectId,
          });
          legalReconcile.errors += 1;
        }

        try {
          const r = await runLegalCalendarReminders({
            db,
            collectionPath: `projects/${projectId}/legal_obligations`,
            notifyResponsible: async (obligationId, obligation, daysUntil) => {
              const { tokens } = await resolveProjectMemberTokens(
                projectId,
                responsibleRoles,
                db,
              );
              if (tokens.length === 0) {
                logger.warn(
                  "[maintenance] legal-reminder no responsible tokens",
                  {
                    projectId,
                    obligationId,
                    kind: obligation.kind,
                  },
                );
                throw new Error(
                  `no_responsible_recipients: project=${projectId} obligation=${obligationId}`,
                );
              }
              const dispatched = await sendMulticastChunked(messaging, tokens, {
                notification: {
                  title: `Obligación legal: ${obligation.label}`,
                  body: `Vence en ${daysUntil} día(s) — ${obligation.legalCitation}`,
                },
                data: {
                  kind: "legal_obligation_reminder",
                  obligationId,
                  projectId,
                  obligationKind: obligation.kind,
                  legalCitation: obligation.legalCitation,
                  daysUntil: String(daysUntil),
                  nextDueAt: obligation.nextDueAt ?? "",
                },
                android: { priority: "high" },
                apns: { headers: { "apns-priority": "10" } },
              });
              legalReminders.notifications.attempted += dispatched.attempted;
              legalReminders.notifications.delivered += dispatched.successCount;
              legalReminders.notifications.failed += dispatched.failureCount;
              legalReminders.notifications.chunks += dispatched.chunkCount;
              legalReminders.notifications.chunkErrors += dispatched.errorCount;
              if (
                dispatched.errorCount > 0 ||
                (dispatched.attempted > 0 && dispatched.successCount === 0)
              ) {
                throw new Error(
                  `fcm_multicast_no_delivery: chunks=${dispatched.errorCount}/${dispatched.chunkCount} ` +
                    `(attempted=${dispatched.attempted}, delivered=${dispatched.successCount}, ` +
                    `failed=${dispatched.failureCount})`,
                );
              }
            },
          });
          legalReminders.scanned += r.scanned;
          legalReminders.remindersEmitted += r.remindersEmitted;
          legalReminders.skipped += r.skippedNotDue + r.skippedIdempotent;
          legalReminders.errors += r.errors;
        } catch (err) {
          logger.error("[maintenance] legal-calendar-reminders failed", {
            projectId,
            err: String(err),
          });
          captureRouteError(err, "maintenance.legal-calendar-reminders", {
            projectId,
          });
          legalReminders.errors += 1;
        }
      };

      await iterateAllProjects(db, PROJECT_PAGE_SIZE, perProject);

      let ufRate: { updated: boolean; reason?: string } = { updated: false };
      try {
        const r = await runUfRateRefresh({
          db,
          fetchUf: async () => {
            const resp = await fetch("https://mindicador.cl/api/uf", {
              signal: AbortSignal.timeout(10_000),
            });
            if (!resp.ok) throw new Error(`mindicador HTTP ${resp.status}`);
            return resp.json();
          },
        });
        ufRate = {
          updated: r.updated,
          ...(r.reason ? { reason: r.reason } : {}),
        };
        if (!r.updated && r.reason) {
          captureRouteError(
            new Error(`uf-rate-refresh: ${r.reason}`),
            "maintenance.uf-rate-refresh",
          );
        }
      } catch (err) {
        logger.error("[maintenance] uf-rate-refresh failed", err as Error);
        captureRouteError(err, "maintenance.uf-rate-refresh");
      }

      logger.info("[maintenance] daily-housekeeping done", {
        projectsScanned,
        exceptions,
        workPermits,
        legalReconcile,
        legalReminders,
        ufRate,
        tookMs: Date.now() - start,
      });
      return res.status(200).json({
        ok: true,
        projectsScanned,
        exceptions,
        workPermits,
        legalReconcile,
        legalReminders,
        ufRate,
        tookMs: Date.now() - start,
      });
    } catch (err) {
      logger.error("[maintenance] daily-housekeeping failed", err);
      captureRouteError(err, "maintenance.daily-housekeeping");
      return res.status(500).json({
        ok: false,
        error: "internal_error",
        message: "daily-housekeeping failed",
      });
    }
  },
);

router.post(
  "/run-contractor-ranking-snapshot",
  verifySchedulerToken,
  async (_req, res) => {
    const start = Date.now();
    try {
      const db = getFirestore();
      const result = await runContractorRankingSnapshot({ db });
      logger.info("[maintenance] contractor-ranking-snapshot done", {
        ...result,
        tookMs: Date.now() - start,
      });
      return res.status(200).json({
        ok: true,
        ...result,
        tookMs: Date.now() - start,
      });
    } catch (err) {
      logger.error("[maintenance] contractor-ranking-snapshot failed", err);
      captureRouteError(err, "maintenance.contractor-ranking-snapshot");
      return res.status(500).json({
        ok: false,
        error: "internal_error",
        message: "contractor-ranking-snapshot failed",
      });
    }
  },
);

router.post(
  "/run-compliance-snapshot",
  verifySchedulerToken,
  async (_req, res) => {
    const start = Date.now();
    try {
      const db = getFirestore();
      const result = await runComplianceSnapshot({ db });
      logger.info("[maintenance] compliance-snapshot done", {
        ...result,
        tookMs: Date.now() - start,
      });
      return res.status(200).json({
        ok: true,
        ...result,
        tookMs: Date.now() - start,
      });
    } catch (err) {
      logger.error("[maintenance] compliance-snapshot failed", err);
      captureRouteError(err, "maintenance.compliance-snapshot");
      return res.status(500).json({
        ok: false,
        error: "internal_error",
        message: "compliance-snapshot failed",
      });
    }
  },
);

router.post(
  "/run-slo-metrics-refresh",
  verifySchedulerToken,
  async (_req, res) => {
    const start = Date.now();
    try {
      const db = getFirestore();
      const result = await runSloMetricsRefresh({ db });
      logger.info("[maintenance] slo-metrics-refresh done", {
        gateClosed: result.gateClosed,
        refreshed: result.refreshed,
        failed: result.failed,
        tookMs: Date.now() - start,
      });
      return res.status(200).json({
        ok: true,
        ...result,
        tookMs: Date.now() - start,
      });
    } catch (err) {
      logger.error("[maintenance] slo-metrics-refresh failed", err);
      captureRouteError(err, "maintenance.slo-metrics-refresh");
      return res.status(500).json({
        ok: false,
        error: "internal_error",
        message: "slo-metrics-refresh failed",
      });
    }
  },
);

export { admin };
export default router;

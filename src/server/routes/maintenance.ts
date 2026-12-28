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
// Mounted as a fourth no-op step after the SUSESO reminder reaper. The
// loader factories degrade to empty arrays in environments where the
// projects/tasks collection is not seeded yet, so the cron is safe to
// run from day one.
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
// El B2dAdminPanel hace render de la serie temporal MRR; sin este job
// solo aparece el punto del mes actual. Endpoint dedicado para Cloud
// Scheduler corriendo día 1 de cada mes a 00:30 UTC.
import { runB2dMrrSnapshot } from "../jobs/runB2dMrrSnapshot.js";
import { runRetentionSweep } from "../jobs/runRetentionSweep.js";
// Plan v2 Bloque A20 — wire critical safety cron: lone-worker escalation.
// Vidas dependen: si un trabajador solo no hace check-in o pulsa "ayuda",
// este job escala (supervisor → brigade → emergency_services).
import { runLoneWorkerEscalationCron } from "../jobs/runLoneWorkerEscalation.js";
import type { EscalationDecision } from "../../services/loneWorker/loneWorkerService.js";
// OLA 1 C5 (2026-06-14) — route a lone-worker escalation to the NEAREST DEA
// (defibrillator). The read-only listAll + nearestDea join lives in
// nearestDeaForProject (service) so it's unit-testable AND the DeaAdapter
// constructor stays out of this route file (the convention guard's coarse
// heuristic flags an Adapter construction in a route as a mutating route).
import { nearestDeaForProject } from "../../services/dea/nearestDeaForProject.js";
// OLA 1 — man-down graduated escalation cron (sibling to lone-worker A20).
// Vidas dependen: un trabajador caído/inmóvil que nadie reconoce debe escalar
// supervisor → brigade → emergency_services sin que nadie pulse un botón.
import {
  runManDownEscalationCron,
  type ManDownEscalationInfo,
} from "../jobs/runManDownEscalation.js";
// Fase 3 (2026-12-27) — el man-down escalado ahora emite un nodo al grafo
// (`man-down-confirmed`, id del catálogo en eventsIncidentsNodeRegistry.ts:13).
// Best-effort: la escritura al ZK nunca puede bloquear el page ni el marker.
import { serverWriteNodes } from "../services/serverZkNodeWriter.js";
import type { RiskNodePayload } from "../../services/zettelkasten/types.js";
// Plan v2 Bloque F6 — wire 3 jobs implementados pero no montados (Sprint 39):
// excepciones expiradas, work_permits expirados, recordatorios obligaciones
// legales. El motor puro deriva el estado, pero hasta que el cron materialize
// el campo `status='expired'` las queries UI (where status=='active') van a
// retornar registros stale. FCM reminders por obligaciones legales son la
// única vía para que el responsable se entere antes del vencimiento.
import { runExceptionAutoExpire } from "../jobs/runExceptionAutoExpire.js";
import { runWorkPermitAutoExpire } from "../jobs/runWorkPermitAutoExpire.js";
import { runLegalCalendarReminders } from "../jobs/runLegalCalendarReminders.js";
import { runLegalObligationReconcile } from "../jobs/runLegalObligationReconcile.js";
import { runUfRateRefresh } from "../jobs/runUfRateRefresh.js";
// PR #482 codex P1 — los datos de lone_worker / exceptions / work_permits /
// legal_obligations viven project-scoped (`projects/{pid}/<col>`), no en root.
// Estos helpers resuelven tokens por role + chunkean envíos FCM en lotes
// de 500 para no perder entregas en brigadas grandes.
import {
  iterateAllProjects,
  resolveProjectMemberTokens,
  LONE_WORKER_ROLE_BUCKETS,
} from "../services/projectTokens.js";
import { sendMulticastChunked } from "../utils/fcmMulticast.js";
// Dimension D pipelines (2026-06-22):
//   1. Contractor ranking snapshot — daily aggregation of per-contractor
//      TRIR/LTIFR from real incidents + captured exposure hours.
//   2. Compliance snapshot — daily snapshot of traffic-light state per project
//      so the executive dashboard can show a compliance trend.
//   3. SLO metrics refresh — pulls Sentry events-stats into `slo_metrics`.
//      Gate: returns immediately when SENTRY_SLO_ENABLED != 'true'.
import { runContractorRankingSnapshot } from "../jobs/runContractorRankingSnapshot.js";
import { runComplianceSnapshot } from "../jobs/runComplianceSnapshot.js";
import { runSloMetricsRefresh } from "../jobs/runSloMetricsRefresh.js";
import { runCentralityRefresh } from "../jobs/runCentralityRefresh.js";

import { getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { getStorage } from 'firebase-admin/storage';
import { getAuth } from 'firebase-admin/auth';

// Legacy `admin` namespace shim — firebase-admin v14 removed the default export.
// This shim mirrors the legacy namespace shape used in pre-v14 code so that the existing
// call sites (`admin.messaging()`, `admin.storage()`, ...) keep working. The shim is
// intentionally a thin facade and never tries to recreate removed behavior like
// `admin.credential` or `admin.initializeApp` — for those, use the subpath imports directly.
const admin = {
  get apps() { return getApps(); },
  messaging: (...args: Parameters<typeof getMessaging>) => getMessaging(...args),
  storage: (...args: Parameters<typeof getStorage>) => getStorage(...args),
  firestore: (...args: Parameters<typeof getFirestore>) => getFirestore(...args),
  auth: (...args: Parameters<typeof getAuth>) => getAuth(...args),
};

// PR #482 codex P1 (round 2) — page size for project enumeration. 500 is
// a safe per-call Firestore limit; deployments with more than 500 projects
// require pagination (cursor) rather than a hard cap.
const PROJECT_PAGE_SIZE = 500;

const router = Router();

router.post("/check-overdue", verifySchedulerToken, async (_req, res) => {
  const start = Date.now();
  try {
    const maintenance = await checkOverdueMaintenance();
    // Sprint 28 H26 — extend the same scheduler invocation to also reap
    // expired EPP assignments. Both jobs are independent and idempotent;
    // running them in sequence here keeps Cloud Scheduler config simple
    // (one cron entry instead of two).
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
    // Phase 5 arista A3 — brigade resource expiry reaper. Independent +
    // idempotent like the PPE step; failure here must not abort the rest.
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
    // Sprint 28 follow-up — third step: SUSESO DIAT/DIEP deadline reminders.
    // Independent + idempotent like the prior two steps.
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
    // B5/B15 — fourth step: DTE issue queue drain (retries DTE emissions
    // that failed transiently post-payment). Independent + idempotent like
    // the prior steps; failure here must not abort the rest.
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
    // Sprint 29 Bucket DD F-E — predictive × calendar pre-warn.
    // Ticket 3cdaa66d-73fe-8199-bd90-dcfbabd92d94 (Audit 2026-08-31):
    // the previous wiring used `() => []` for every loader, so the cron
    // always returned scanned=0 even when projects/tasks existed. We now
    // enumerate real projects with `iterateAllProjects` (cursor-paginated,
    // 500/page, 100k hard cap) and read real MaintenanceTask docs from
    // `tenants/{tid}/projects/{pid}/maintenance_tasks` with status in
    // (scheduled, in_progress) so the dispatcher only sees actionable work.
    // The push/email/calendar hooks remain dry-run by default — production
    // deployment wires the real FCM/Calendar adapters here.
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
          // MaintenanceTask is tenant-scoped (`tenants/{tid}/projects/{pid}/...`).
          // The pid-only contract of runCalendarPreWarn is sufficient for the
          // route wrapper because the same project doc carries `tenantId`;
          // we read that here and the loader stays collection-shaped.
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
        // Dry-run: dispatch returns { ok: false } so the cron's warning path
        // is exercised and counted without spamming FCM/Calendar. Wire real
        // dispatchers before promoting this past staging.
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
    // Sprint 56 follow-up — fifth step: resilience health alert.
    // Server-side check del firestore reachability + alert FCM a admins
    // si flips a critical. Política `strict` para no spammear con
    // subsystems no-medibles desde server (slm/zk/device_kek son
    // client-only y devuelven 'unknown' → degraded bajo slm_priority).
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
            // Ping a un doc canónico — si la lectura falla, Firestore está down.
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
          // Network siempre healthy server-side — si el cron corre, hay red.
          network: async () => ({
            id: "network",
            status: "healthy",
            detail: "Server-side cron running → network up.",
          }),
        },
        checkerTimeoutMs: 4_000,
        overallPolicy: "strict",
        notifyOps: async (report) => {
          // Recolectar FCM tokens de admins globales (claim role='admin').
          // Estrategia: query users where customClaims.role='admin' usaria
          // Auth Admin SDK; aquí seguimos el patrón existing y leemos los
          // tokens desde `users/{uid}.fcmTokens[]` para usuarios cuyo
          // `role === 'admin'` en el doc.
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
            adminTokens = Array.from(new Set(adminTokens)); // dedup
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
          // Prune tokens FCM reported as permanently dead so the admin
          // fcmTokens[] arrays don't grow unbounded. Best-effort.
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

// Dedicated DTE queue drain — provisioned by deploy.yml every 10 minutes
// for the SII 24-hour issuance window. This must remain a separate endpoint
// from check-overdue so the dedicated Cloud Scheduler job targets a real,
// independently observable handler.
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

// Dedicated brigade-resource expiry reaper — provisioned by deploy.yml hourly.
// The same job also runs as an isolated step inside check-overdue; this wrapper
// gives the dedicated cron a real route without duplicating the domain logic.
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

// Sprint E backend debt (2026-05-16) — B2D MRR monthly snapshot.
//
//   POST /api/maintenance/run-b2d-mrr-snapshot
//
// Cloud Scheduler corre esto día 1 de cada mes a 00:30 UTC. El job
// SIEMPRE cierra el mes inmediatamente anterior (cron en Jun 1 →
// cierra mayo), computando métricas AS-OF el último ms del mes
// cerrado en UTC. Es idempotente: re-correr en cualquier momento
// del mes en curso sigue cerrando el mismo mes-anterior (capturedAt
// original se preserva via merge). Si necesitas el live state del
// mes en curso, usa `GET /api/admin/b2d/metrics`.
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

// Ticket 39baa66d-73fe-81f8 — Privacy retention sweep.
//
//   POST /api/maintenance/run-retention-sweep
//
// Cloud Scheduler should run this weekly after business hours. The job applies
// the deterministic retention policy to real Firestore docs, respecting legal
// holds, never deleting source docs under ADR-0024, and persisting an audited
// archive-only run report in `retention_sweep_runs/{runId}`.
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

// Plan v2 Bloque A20 — lone-worker escalation cron.
//
//   POST /api/maintenance/run-lone-worker-escalation
//
// Cloud Scheduler debería correr esto CADA 5 MINUTOS sobre las sesiones
// activas en `projects/{pid}/lone_worker_sessions`. El pure decide engine
// (`loneWorker/loneWorkerService.ts`) determina cuándo escalar y a qué
// nivel; este endpoint enumera proyectos, invoca el cron por cada uno con
// el path project-scoped, y emite FCM (chunkeado a 500 tokens por call)
// a supervisor/brigade/emergency_services del proyecto. Idempotente por
// (sessionId, level, día).
//
// PR #482 codex P1 — antes de este fix el job se invocaba con path raíz
// (`lone_worker_sessions/*`) y tokens leídos del doc de sesión; ambas vías
// devuelven vacío en producción porque la data real es project-scoped y los
// docs no contienen arrays de tokens. Resultado: cron OK con cero entregas.
//
// Auth: `verifySchedulerToken` middleware — Cloud Scheduler envía el
// shared secret en el header `X-Scheduler-Token`.
router.post(
  "/run-lone-worker-escalation",
  verifySchedulerToken,
  async (req, res) => {
    // Deploy verification must exercise the scheduler auth + Cloud Run route
    // without paging real responders or mutating escalation markers.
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

        // Nearest-DEA finder (read-only; the listAll + nearestDea join lives in
        // nearestDeaForProject). Only invoked when an escalation actually has a
        // location — escalations are rare. Failure is non-fatal: the escalation
        // still goes out, just without the AED hint.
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
          // PR #482 codex P1 (round 3): `resolveProjectMemberTokens` throws
          // `ProjectTokenLookupError` on Firestore read failures; the cron's
          // try/catch around notifyHook ensures the marker is NOT written
          // and the next 5-minute pass retries. Vidas dependen.
          const { tokens } = await resolveProjectMemberTokens(
            projectId,
            roles,
            db,
          );
          if (tokens.length === 0) {
            // No throw on "lookup succeeded but no recipients" — but ALSO
            // do not mark this escalation as delivered. Throw so the cron
            // skips the idempotency marker and retries next pass. The
            // operator must then provision the role; until they do, the
            // cron will log this warning every 5 minutes (acceptable noise
            // for a safety-critical hole).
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
          // Nearest DEA (AED) to the worker — routes the responder to the closest
          // defibrillator. FCM data values must be strings; omitted if there is
          // no location or no located DEA in the project.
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
              // Worker's last-known location so the responder can actually GO to
              // them (not just see which session escalated). FCM data values
              // must be strings; omitted when the session has no location.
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
          // PR #482 codex P1 (round 2): chunk-level transport failures must
          // surface so the cron skips the idempotency marker and the next
          // 5-minute pass retries — otherwise a transient FCM outage marks
          // the escalation as "delivered" with zero successful sends.
          //
          // PR #482 codex P1 (round 4): also fail when ALL tokens failed
          // delivery (successCount=0 with failures>0). `sendEachForMulticast`
          // never throws on per-token failures; it just returns
          // failureCount=N, which would otherwise mark the escalation as
          // delivered with zero recipients reached. Vidas dependen.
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
          // Fase 3 (2026-12-27) — emitir el nodo `lone-worker-escalated` al grafo.
          // Best-effort y fault-isolated: el FCM ya se entregó y el marker del job
          // ya se reclamó — un fallo del grafo no revierte nada. No usa new Date():
          // el metadata sale solo de `decision` (campos fijos que el job deriva de
          // la sesión) para que el hash SHA-256 de `nodeIdFor` sea estable y un
          // reintento de notifyForLevel no duplique el doc.
          try {
            const zkNodePayload: RiskNodePayload = {
              title: `Trabajador solo escalado (${decision.level})`,
              description: decision.message,
              type: "lone-worker-escalated",
              severity:
                decision.level === "emergency_services" ? "high" : "medium",
              metadata: {
                sessionId,
                level: decision.level,
                triggeredAtIso: decision.triggeredAt,
                message: decision.message,
                ...(decision.lastKnownLocation
                  ? {
                      lat: decision.lastKnownLocation.lat,
                      lng: decision.lastKnownLocation.lng,
                      locAt: decision.lastKnownLocation.at,
                    }
                  : {}),
              },
              connections: [],
              references: [],
            };
            await serverWriteNodes(
              [zkNodePayload],
              { projectId },
              { createdBy: "system", createdByEmail: null },
            );
          } catch (zkErr) {
            logger.warn?.(
              "[maintenance] lone-worker zk node write failed",
              {
                projectId,
                sessionId,
                level: decision.level,
                err: String(zkErr),
              },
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

// OLA 1 — man-down graduated escalation cron.
//
//   POST /api/maintenance/run-man-down-escalation
//
// Cloud Scheduler corre esto CADA MINUTO sobre `projects/{pid}/mandown_events`
// con status='active'. El motor puro (`loneWorker/manDownEscalationStage.ts`)
// decide qué niveles corresponden según el tiempo sin ACK; este endpoint
// enumera proyectos, invoca el cron por cada uno con el path scoped, y emite
// FCM al bucket de cada nivel (supervisor → brigade → emergency_services).
// Idempotente por (eventId, level, día).
//
// Cadencia 1 min (más agresiva que lone-worker, 5 min): un trabajador caído
// puede estar inconsciente y `useManDownDetection` ya disparó UN aviso al
// detectar; sin re-escalación nadie amplía el círculo. Vidas dependen.
//
// Auth: `verifySchedulerToken` (Cloud Scheduler shared secret).
router.post(
  "/run-man-down-escalation",
  verifySchedulerToken,
  async (req, res) => {
    // The deploy probe verifies scheduler authentication and routing without
    // triggering a real life-safety escalation for an active event.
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

        // Reuses LONE_WORKER_ROLE_BUCKETS — man-down levels are aligned with the
        // lone-worker role buckets so recipient resolution is identical. Same
        // retry semantics as lone-worker: no-recipients / chunk-errors /
        // all-failed throw so the cron skips the idempotency marker and the next
        // 1-minute pass retries. Vidas dependen.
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
              // Worker's last-known coords (FCM data values must be strings).
              // Omitted when the event's GPS was unavailable.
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
          // Fase 3 (2026-12-27) — emitir el nodo `man-down-confirmed` al grafo.
          // Va ANTES del audit_logs para que la auditoría registre la mutación ya
          // hecha (CLAUDE.md #3). Best-effort y fault-isolated: si la escritura al
          // ZK falla, se loguea y el flujo sigue — el page FCM y el marker ya
          // ocurrieron y vidas dependen de ellos. El marker atómico
          // (claimEscalationMarker) garantiza un nodo por (evento, nivel, día):
          // el sweep de cada minuto no duplica.
          try {
            const zkNodePayload: RiskNodePayload = {
              title: `Hombre caído sin confirmación (${info.level})`,
              description: info.message,
              type: "man-down-confirmed",
              severity: info.level === "emergency_services" ? "high" : "medium",
              metadata: {
                eventId: info.eventId,
                workerId: info.workerId,
                workerName: info.workerName,
                level: info.level,
                triggeredAtIso: info.triggeredAtIso,
                escalatedAtIso: new Date().toISOString(),
              },
              connections: [],
              references: [],
            };
            await serverWriteNodes(
              [zkNodePayload],
              { projectId },
              { createdBy: "system", createdByEmail: null },
            );
          } catch (zkErr) {
            logger.warn("[maintenance] man-down zk node write failed", {
              projectId,
              eventId: info.eventId,
              level: info.level,
              err: String(zkErr),
            });
          }
          // CLAUDE.md #3/#14 — record the escalation in the append-only audit
          // trail. A Ley 16.744 / DS 44 post-incident review needs WHEN the
          // system auto-paged WHOM (esp. emergency_services). Server-stamped
          // (scheduler-initiated, no user). Awaited + fault-isolated: an audit
          // failure logs + captures but must NOT skip the idempotency marker —
          // the page DID deliver, so we never rethrow here (re-paging on an
          // audit hiccup would be worse). Mirrors peer crons (checkExpiredPpe,
          // checkExpiredBrigadeResources) which audit directly with a null uid.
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
              // Cron self-caught failures (scan / marker / notify) are RETURNED,
              // not thrown — surface them to the error tracker so a project whose
              // man-down escalation is silently failing pages ops, instead of the
              // 1-minute sweep reporting HTTP 200 forever with only a warn line.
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

// Plan v2 Bloque F6 — daily housekeeping: expire stale exceptions and work
// permits, reconcile legal obligations, dispatch reminders, and refresh UF.
// deploy.yml configures the endpoint for 00:00 America/Santiago; this source
// comment does not verify the external Cloud Scheduler state.
//
//   POST /api/maintenance/run-daily-housekeeping
//
// Tres pasos independientes + idempotentes; failure de uno no aborta
// los otros (catch + log + continue).
//
// PR #482 codex P1 — los tres jobs solían invocarse con `{ db }` solamente,
// lo que apuntaba a colecciones raíz inexistentes en producción (la data
// real vive en `projects/{pid}/{exceptions,work_permits,legal_obligations}`).
// Esta versión enumera proyectos y aplica cada job con `collectionPath`
// scoped, además de pasar `notifyResponsible` real (sin él los reminders
// legales se persistían sin disparar FCM).
router.post(
  "/run-daily-housekeeping",
  verifySchedulerToken,
  async (req, res) => {
    const start = Date.now();
    // PR #482 codex P2 (round 2): top-level try/catch — antes el
    // `projects/{}` initial get() podía rechazarse fuera del catch
    // per-project, dejando una unhandled rejection y al scheduler sin
    // respuesta estructurada para reintentar.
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
      // Headcount-triggered legal-obligation reconcile (CPHS≥25 / Depto
      // Prevención≥100). Runs BEFORE the reminder pass below so an obligation
      // a roster change just made mandatory is reminded in the same run.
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

        // PR #482 codex P1 (round 4): work_permits viven tenant-scoped en
        // `tenants/{tenantId}/projects/{pid}/work_permits` (ver
        // `services/workPermits/workPermitFirestoreAdapter.ts:49`). Resolver
        // tenantId desde el doc del proyecto; fallback a projectId si el
        // campo no existe (legacy projects, mismo pattern que
        // `routes/emergency.ts:243` para tenants/emergency_alerts).
        //
        // Codex round-5 P2 (PR #483 follow-up) — nullish coalescing trataba
        // `""` como valor válido, produciendo `tenants//projects/...` que
        // Firestore rechaza en query → auto-expire fallaba para cada
        // proyecto con `tenantId: ""`. Guard explícito: string no-vacía o
        // fallback a projectId.
        const projectData = projectDoc.data() as { tenantId?: unknown };
        const rawTenantId = projectData?.tenantId;
        const tenantId =
          typeof rawTenantId === "string" && rawTenantId.trim().length > 0
            ? rawTenantId.trim()
            : projectId;

        const collectionPath = `tenants/${tenantId}/projects/${projectId}/work_permits`;
        try {
          const r = await runWorkPermitAutoExpire({
            db,
            collectionPath,
            // Ticket 3cdaa66d-73fe-813d-acc0-c492f677ee16 (Audit-2026-08-31):
            // el job marcaba status='expired' y nadie se enteraba. notifyExpired
            // es opcional en las deps y este camino productivo no lo pasaba, asi
            // que la rama entera quedaba muerta. Notificacion in-app durable
            // (queda el doc, no depende de FCM), espejo de checkExpiredPpe.ts.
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
              // Fase 3 (2026-12-27) — emitir el nodo `permit-expired` al grafo.
              // Best-effort y fault-isolated: el permiso ya quedó `expired` y la
              // notificación in-app ya se escribió — un fallo del grafo no revierte
              // nada. El audit `work_permits.auto_expired` viene después (regla #3).
              // La emisión usa campos fijos del doc: el barrido es idempotente
              // (status 'active' -> 'expired'), así que un nodo por permiso.
              try {
                const zkNodePayload: RiskNodePayload = {
                  title: `Permiso de trabajo vencido: ${docId}`,
                  description:
                    `El permiso de trabajo ${docId}${doc.kind ? ` (${doc.kind})` : ""} ` +
                    `venció el ${doc.validUntil ?? "fecha no registrada"}. ` +
                    `Renovar o retirar la autorización antes de continuar la faena.`,
                  type: "permit-expired",
                  severity: "high",
                  metadata: {
                    permitId: docId,
                    workerUid: doc.workerUid ?? null,
                    kind: doc.kind ?? null,
                    validUntil: doc.validUntil ?? null,
                    expiredAt: new Date().toISOString(),
                  },
                  connections: [],
                  references: [],
                };
                await serverWriteNodes(
                  [zkNodePayload],
                  { projectId },
                  { createdBy: "system", createdByEmail: null },
                );
              } catch (zkErr) {
                logger.warn?.(
                  "[maintenance] work-permit zk node write failed",
                  {
                    projectId,
                    permitId: docId,
                    err: String(zkErr),
                  },
                );
              }
            },
          });
          workPermits.scanned += r.scanned;
          workPermits.expired += r.expired;
          workPermits.errors += r.errors;
          // Trazabilidad legal: expirar un permiso de trabajo es un acto con
          // consecuencia normativa y hasta ahora no dejaba fila de auditoria
          // (solo expiredBy en el propio doc, sobrescribible). Actor de sistema
          // porque el cron no tiene usuario; mismo patron que legal-reconcile.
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

        // Reconcile headcount-triggered obligations FIRST so any obligation a
        // roster change just made mandatory exists before the reminder pass.
        try {
          const rec = await runLegalObligationReconcile({ db, projectId });
          if (rec.created.length > 0) {
            legalReconcile.projectsReconciled += 1;
            legalReconcile.obligationsCreated += rec.created.length;
            // Audit invariant (#3/#14): one awaited row per project that changed,
            // system actor (the cron has no user). Failure is logged, never aborts.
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
              // PR #482 codex P1 (round 3): same retry semantics as lone-worker.
              // Token-lookup failure → throw via ProjectTokenLookupError.
              // Empty recipient set → throw too: marker not written, next
              // daily run retries. For legal reminders the noise floor is
              // 1×/day so a missing supervisor provisioning generates one
              // warn per obligation per day until the operator fixes it.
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
              // PR #482 codex P1 (round 2): chunk-level errors deben abortar
              // el marker idempotente para que el próximo run reintente.
              // Plazos regulatorios (DS 44/2024, ex DS 54 derogado 01-02-2025;
              // Ley 16.744) no toleran "marked sent" sin entrega.
              //
              // PR #482 codex P1 (round 4): además, all-failed multicast
              // (successCount=0 + failureCount>0) también es no-delivery.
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

      // Global daily UF (Unidad de Fomento) rate refresh — NOT per-project.
      // Fail-soft: runUfRateRefresh keeps the last cached value on fetch/parse
      // failure; the outer guard also catches a Firestore write error so it
      // never aborts the housekeeping run. Public Banco Central data.
      let ufRate: { updated: boolean; reason?: string } = { updated: false };
      try {
        const r = await runUfRateRefresh({
          db,
          fetchUf: async () => {
            // Bounded fetch: an upstream that stalls the body would otherwise
            // hang the housekeeping response until the Cloud Run request timeout.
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
        // Fail-soft keeps the last cached value, but a PERSISTENT failure must
        // reach Sentry (not just the daily log) so a stale rate gets noticed.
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

      let centrality = {
        projects: 0,
        updated: 0,
        missingNodes: 0,
        errors: 0,
      };
      try {
        centrality = await runCentralityRefresh({ db });
      } catch (err) {
        logger.warn("[maintenance] centrality-refresh failed", {
          err: String(err),
        });
        captureRouteError(err, "maintenance.centrality-refresh");
        centrality.errors += 1;
      }

      logger.info("[maintenance] daily-housekeeping done", {
        projectsScanned,
        exceptions,
        workPermits,
        legalReconcile,
        legalReminders,
        ufRate,
        centrality,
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
        centrality,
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

// ── Dimension D pipeline: Contractor ranking snapshot ─────────────────────
//
//   POST /api/maintenance/run-contractor-ranking-snapshot
//
// Daily aggregation of per-contractor TRIR/LTIFR from real incidents and
// captured exposure hours. Cloud Scheduler: daily at 06:00 UTC.
//
// Reads:  `contractor_exposure_hours` (man-hours per contractor per period)
//         `incidents` + `tenants/{tid}/projects/{pid}/incidents`
// Writes: `contractor_ranking_snapshots/{projectId}_{YYYY-MM}`
//
// Auth: verifySchedulerToken (Cloud Scheduler shared secret / OIDC).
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

// ── Dimension D pipeline: Daily compliance snapshot ────────────────────────
//
//   POST /api/maintenance/run-compliance-snapshot
//
// Daily snapshot of the traffic-light compliance state for every project.
// Feeds the executive dashboard compliance-trend chart. Cloud Scheduler:
// daily at 07:00 UTC.
//
// Reads:  `projects/{projectId}` (profile: workersCount, industry, hazmat…)
//         + trafficLightEngine (pure, deterministic)
// Writes: `compliance_snapshots/{projectId}_{YYYY-MM-DD}`
//
// Auth: verifySchedulerToken.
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

// ── Dimension D pipeline: SLO metrics refresh ─────────────────────────────
//
//   POST /api/maintenance/run-slo-metrics-refresh
//
// Pulls Sentry events-stats into `slo_metrics/{sloId}/daily` so the
// SloErrorBudget dashboard can render real burn-rate sparklines. Cloud
// Scheduler: daily at 08:00 UTC.
//
// COWORK-GATED: requires SENTRY_API_TOKEN + SENTRY_ORG + SENTRY_PROJECT_ID
// in the environment AND SENTRY_SLO_ENABLED=true. Until provisioned, returns
// { ok: true, gateClosed: true } (honest-empty state) — the dashboard already
// renders "Sin métricas" when the collection is empty.
//
// TODO(sprint): provision SENTRY_API_TOKEN in Secret Manager and set
//   SENTRY_SLO_ENABLED=true in the Cloud Run environment to activate.
//   See .env.example L581-585 for the required variables.
//
// Auth: verifySchedulerToken.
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

// Re-export `admin` access through this module so the test harness can
// inject a fake; defensively imported here to keep this file the single
// entry point for the maintenance HTTP surface.
export { admin };
export default router;

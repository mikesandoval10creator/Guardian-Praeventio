import express from "express";
// Express 5 forwards rejected async handlers to the terminal error middleware.
import helmet from "helmet";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
// Sprint 39 audit (2026-05-15) — MemoryStore default de express-rate-limit
// no es seguro en Cloud Run multi-replica (cada pod tiene su contador). El
// FirestoreRateLimitStore comparte estado entre instancias usando una
// transaction Firestore por increment. Ver
// src/server/rateLimit/firestoreRateLimitStore.ts.
import { makeFirestoreRateLimitStore } from "./src/server/rateLimit/firestoreRateLimitStore.js";
import { configureTrustProxy } from './src/server/config/trustProxy.js';
// vite is imported dynamically inside the dev-only block below to avoid breaking production where vite is not installedimport path from "path";
import path from "path";
import cookieParser from "cookie-parser";
import session from "express-session";
// Sprint 39 audit (2026-05-15) — express-session sin store persistente
// resultaba en MemoryStore por default → state OAuth se perdía entre
// instancias Cloud Run. FirestoreSessionStore lo arregla con un Store
// backed by Firestore (collection `_sessions`). Ver
// src/server/sessionStore/firestoreSessionStore.ts.
import { makeFirestoreSessionStore } from "./src/server/sessionStore/firestoreSessionStore.js";
import { resolveSessionStore } from "./src/server/sessionStore/resolveSessionStore.js";
import crypto from "crypto";
import dotenv from "dotenv";
import { Resend } from "resend";
import { initializeRAG } from "./src/services/ragService.js";
import { updateGlobalEnvironmentalContext } from "./src/services/environmentBackend.js";
import { logger, runWithRequestContext } from "./src/utils/logger.js";
import { initTracing, getActiveTraceId } from "./src/services/observability/tracing.js";
import { validateKmsBootConfig } from "./src/server/kmsPreflight.js";
import { validateWebpayBootConfig } from "./src/server/webpayPreflight.js";
import { validateAdcBootConfig } from "./src/server/adcPreflight.js";
// Billing imports (buildInvoice, webpayAdapter, stripeAdapter, withIdempotency,
// webpayMetrics, mercadoPagoAdapter, currency, billing/types) moved to
// src/server/routes/billing.ts in Round 17 R2 Phase 2 split. `isAdminRole`
// went with them; in Round 17 R1 it was re-imported here for the IoT
// rotate-secret endpoint, and in Round 19 R2 Phase 4 it moved AGAIN — this
// time into telemetry.ts. server.ts no longer imports it.
// Webpay-specific `performance` import + googleapis Play client also moved.
import { sentryAdapter } from "./src/services/observability/sentryAdapter.js";
import { getErrorTracker } from "./src/services/observability/index.js";
// `assertProjectMember`/`ProjectMembershipError` formerly used inline by
// /api/audit-log; moved with the route into src/server/routes/audit.ts in
// Round 16 R5 Phase 1 split.
// Round 19 R2 Phase 4 split: gemini, reports, telemetry, gamification, misc
// extracted from server.ts. Earlier phases moved admin/health/audit/push,
// billing, curriculum/projects/oauth.
import { largeBodyJson } from "./src/server/middleware/largeBodyJson.js";
import { securityHeaders } from "./src/server/middleware/securityHeaders.js";
import { stampCspNonce } from "./src/server/middleware/stampCspNonce.js";
// TestSprite TC075 — JSON 404 for the /api namespace. Mounted after every
// /api router (see below) so unknown API paths and wrong methods answer
// `{"error":"not_found"}` instead of Express' HTML 404 / the SPA shell.
import { apiNotFoundJson } from "./src/server/middleware/apiNotFound.js";
// Sprint 28 Bucket B3 — transversal Zod validation factory. Closes audit
// hallazgo H17. Each opt-in route mounts `validate(schema)` as the FIRST
// barrier; legacy `typeof` guards stay in place until Sprint 29.
import adminRouter from "./src/server/routes/admin.js";
// Sprint 23 Bucket CC — B2D admin (key management + revenue dashboards).
import b2dAdminRouter from "./src/server/routes/b2dAdmin.js";
// Sprint 23 Bucket BB — B2D public API (Climate / Hazmat / Normativa / Suite).
import b2dApiRouter from "./src/server/routes/b2d/index.js";
// Sprint 36 — Public OpenAPI 3.1 spec auto-generated from Zod schemas.
// Mounted before the global /api/ rate limiter so integrator tooling
// (Postman, Stoplight, etc.) can fetch the spec without auth or quota.
import openapiRouter from "./src/server/routes/openapi.js";
import { cspReportHandler } from "./src/server/routes/cspReport.js";
import healthRouter from "./src/server/routes/health.js";
// Sprint 26 Bucket VV — HealthVault QR sharing (ADR 0012).
import healthVaultRouter from "./src/server/routes/healthVault.js";
import healthProfessionalsRouter from "./src/server/routes/healthProfessionals.js";
import healthVaultProfessionalRouter from "./src/server/routes/healthVaultProfessional.js";
// §2.28 (2026-05-21) — Server-side photogrammetry (COLMAP/Modal) DESCARTADO
// por directiva usuario: digital twin + maqueta 3D deben procesarse ON-DEVICE
// (celular del usuario) para reducir costos. Stack on-device:
// WebXR depth-sensing + MediaPipe + Three.js + TFLite. Ver TODO.md §2.28.
// El router /api/photogrammetry se removió junto con cloud-run/photogrammetry-worker/.
// Sprint 27 (audit H20) — overdue-maintenance reaper, called by Cloud
// Scheduler. Gated by verifySchedulerToken at the route level.
import maintenanceRouter from "./src/server/routes/maintenance.js";
import projectHealthRouter from "./src/server/routes/projectHealth.js";
// 2026-05-15 — BCN snapshot router (Biblioteca del Congreso Nacional)
// para BunkerManager offline. Lazy data fetch + cache 1h.
import { bcnRouter } from "./src/server/routes/bcn.js";
import normativesRouter from "./src/server/routes/normatives.js";
import mcpAppRouter from "./src/server/routes/mcpApp.js";
import auditRouter from "./src/server/routes/audit.js";
import pushRouter from "./src/server/routes/push.js";
import {
  billingApiRouter,
  billingWebpayRouter,
} from "./src/server/routes/billing.js";
import curriculumRouter, {
  webauthnChallengeRouter,
} from "./src/server/routes/curriculum.js";
import projectsRouter, {
  invitationsRouter,
} from "./src/server/routes/projects.js";
import {
  oauthGoogleApiRouter,
  oauthGoogleAuthRouter,
} from "./src/server/routes/oauthGoogle.js";
import geminiRouter from "./src/server/routes/gemini.js";
// Sprint 32 Bucket UU — RLHF feedback loop (POST /api/ai/feedback,
// GET /api/ai/feedback/summary). Mounted under /api/ai so we have a
// dedicated namespace for AI-meta endpoints (separate from the Gemini
// dispatch surface in /api/gemini).
import aiFeedbackRouter from "./src/server/routes/aiFeedback.js";
import reportsRouter from "./src/server/routes/reports.js";
import incidentReportRouter from "./src/server/routes/incidentReport.js";
import susesoRouter from "./src/server/routes/suseso.js";
import telemetryRouter from "./src/server/routes/telemetry.js";
import gamificationRouter from "./src/server/routes/gamification.js";
import miscRouter from "./src/server/routes/misc.js";
import organicRouter from "./src/server/routes/organic.js";
import wisdomCapsuleRouter from "./src/server/routes/wisdomCapsule.js";
import subscriptionRouter from "./src/server/routes/subscription.js";
// Audit 2026-Q4 — Pilot entitlement admin endpoints (grant / list / revoke).
// Mounted under /api/admin alongside the existing admin router.
import adminPilotsRouter from "./src/server/routes/adminPilots.js";
import accountRouter from "./src/server/routes/account.js";
import zettelkastenRouter from "./src/server/routes/zettelkasten.js";
import commuteRouter from "./src/server/routes/commute.js";
import emergencyRouter from "./src/server/routes/emergency.js";
import digitalTwinRouter from "./src/server/routes/digitalTwin.js";
// Sprint 33 wire W4 — POST /api/incidents/report. Punto canónico para
// near-miss/incident/post-mortem; dispara awardXp positivo, persiste bajo
// tenants/{tid}/projects/{pid}/incidents y delega a indexIncident() para
// hacer el resumen buscable vía RAG.
import incidentsRouter from "./src/server/routes/incidents.js";
import cadRouter from "./src/server/routes/cad.js";
import complianceRouter from "./src/server/routes/compliance.js";
import documentsRouter from "./src/server/routes/documents.js";
// Sprint 31 Bucket PP — DS 67 (Reglamento Interno) + DS 76 (Subcontratación
// Mining) PDF generators. Mounted under /api/compliance so the URL space
// matches Ley 19.628 endpoints (one compliance surface, not two).
import ds67ds76Router from "./src/server/routes/ds67ds76.js";
import complianceKmsSigningRouter from "./src/server/routes/complianceKmsSigning.js";
// Épica B1 (capa 2) — DS 67 cotización-adicional simulator over the real
// siniestralidad of the project (pure engine + incident aggregation).
import ds67SimulatorRouter from "./src/server/routes/ds67.js";
// Sprint 38 — Generic compliance emission endpoint per ADR-0017
// (multi-jurisdiction document generation). Pre-existing router that
// remained unmounted; activated here as part of Sprint E backend debt
// cleanup (2026-05-16). Generates documents only — never pushes to
// SUSESO/SII/etc per the no-org-integration directive.
import complianceEmitRouter from "./src/server/routes/complianceEmit.js";
// Sprint 23 Bucket GG — DTE / SII admin endpoints (Bsale-backed).
import dteRouter from "./src/server/routes/dte.js";
// Sprint 24 Bucket KK — onboarding wizard endpoint.
import onboardingRouter from "./src/server/routes/onboarding.js";
// Admin/onboarding block (B17) — pyme onboarding maturity + plan wizard were
// orphaned; consumers usePymeOnboarding / usePymeWizard hit 404.
import pymeOnboardingRouter from "./src/server/routes/pymeOnboarding.js";
import pymeWizardRouter from "./src/server/routes/pymeWizard.js";
// Sprint 39 PASO 2 — Wire UI bridge routes (persistence layer + insights).
import sitebookRouter from "./src/server/routes/sitebook.js";
import insightsRouter from "./src/server/routes/insights.js";
// sprintK.ts monolito eliminado (2026-05-18). Cada feature ahora vive en
// su propio router dedicado (ver imports `vulnerability`, `sif`, `waste`,
// `correctiveActions`, `loto`, `equipment`, `dataQuality`, `incidentBundle`,
// `inbox` y todos los previos).
// Sprint K reformulation 2026-05-17 — dedicated routers per feature
// (see docs/SPRINT_K_REFORMULATED.md). Mounted BEFORE the monolith so
// migrated routes take precedence and can be removed from the monolith
// progressively without breaking consumers.
import incidentTrendsRouter from "./src/server/routes/incidentTrends.js";
import dataConfidenceRouter from "./src/server/routes/dataConfidence.js";
import portableHistoryRouter from "./src/server/routes/portableHistory.js";
import personalPassportRouter from "./src/server/routes/personalPassport.js";
// Offline block (B16) — sync-status tracker was orphaned; consumer useSyncStatus
// hit 404. Paths /:projectId/sync-status/*.
import syncStatusRouter from "./src/server/routes/syncStatus.js";
// B16 (2026-06-08): durable conflict_queue persistence — wires the orphan
// engine src/services/sync/conflictQueue.ts. Paths /:projectId/conflict-queue/*.
import conflictQueueRouter from "./src/server/routes/conflictQueue.js";
import confidentialReportsRouter from "./src/server/routes/confidentialReports.js";
import apprenticeshipRouter from "./src/server/routes/apprenticeship.js";
import lessonsLearnedRouter from "./src/server/routes/lessonsLearned.js";
import riskRadarRouter from "./src/server/routes/riskRadar.js";
import positiveObservationsRouter from "./src/server/routes/positiveObservations.js";
import residualRiskRouter from "./src/server/routes/residualRisk.js";
import maturityRouter from "./src/server/routes/maturity.js";
// Risk block (B2) — implemented + unit-tested but never mounted (orphans).
// riskRanking feeds 3 dashboard cards; shiftRiskPanel composes the shift panel.
import riskRankingRouter from "./src/server/routes/riskRanking.js";
import shiftRiskPanelRouter from "./src/server/routes/shiftRiskPanel.js";
import drillsManagerRouter from "./src/server/routes/drillsManager.js";
import workerReadinessRouter from "./src/server/routes/workerReadiness.js";
import workPermitsRouter from "./src/server/routes/workPermits.js";
import preShiftRiskRouter from "./src/server/routes/preShiftRisk.js";
import cphsMinuteRouter from "./src/server/routes/cphsMinute.js";
import offlineInspectionsRouter from "./src/server/routes/offlineInspections.js";
import qrSignatureRouter from "./src/server/routes/qrSignature.js";
import emergencyBrigadeRouter from "./src/server/routes/emergencyBrigade.js";
import engineeringControlsRouter from "./src/server/routes/engineeringControls.js";
import operationalChangeRouter from "./src/server/routes/operationalChange.js";
import shiftHandoverRouter from "./src/server/routes/shiftHandover.js";
import culturePulseRouter from "./src/server/routes/culturePulse.js";
import knowledgeBaseRouter from "./src/server/routes/knowledgeBase.js";
import pdcaRouter from "./src/server/routes/pdca.js";
import suppliersRouter from "./src/server/routes/suppliers.js";
import annualReviewRouter from "./src/server/routes/annualReview.js";
import leadershipRouter from "./src/server/routes/leadership.js";
import projectClosureRouter from "./src/server/routes/projectClosure.js";
import drivingSafetyRouter from "./src/server/routes/drivingSafety.js";
// Sprint K final batch — migrados del monolito (2026-05-18).
import vulnerabilityRouter from "./src/server/routes/vulnerability.js";
import sifRouter from "./src/server/routes/sif.js";
import wasteRouter from "./src/server/routes/waste.js";
import correctiveActionsRouter from "./src/server/routes/correctiveActions.js";
import lotoRouter from "./src/server/routes/loto.js";
import custodyChainRouter from "./src/server/routes/custodyChain.js";
import equipmentRouter from "./src/server/routes/equipment.js";
// EPP/Assets block (B10) — orphaned: eppFlow (EPP inspection + order sign/PDF),
// equipmentQr (QR register + pre-use), hazmatInventory (stateless next-state
// inventory). Consumers useEppFlow / useEquipmentQr / HazmatStorage hit 404.
import eppFlowRouter from "./src/server/routes/eppFlow.js";
import equipmentQrRouter from "./src/server/routes/equipmentQr.js";
import hazmatInventoryRouter from "./src/server/routes/hazmatInventory.js";
import dataQualityRouter from "./src/server/routes/dataQuality.js";
import incidentBundleRouter from "./src/server/routes/incidentBundle.js";
// Incident block (B4) — orphaned routers: incidentFlow (report → investigation
// → lesson → microtraining lifecycle) and stoppage (stateless work-stoppage
// transitions). Consumers useIncidentFlow / useStoppage hit 404 until mounted.
import incidentFlowRouter from "./src/server/routes/incidentFlow.js";
import stoppageRouter from "./src/server/routes/stoppage.js";
import inboxRouter from "./src/server/routes/inbox.js";
// F.19 Photo Evidence — metadata + linkage endpoints (bytes upload via Storage).
import photoEvidenceRouter from "./src/server/routes/photoEvidence.js";
// Audited worker mutations (server-side traceability of critical mutations).
import workersRouter from "./src/server/routes/workers.js";
// F.28 Explainability — stateless "porque..." rationale endpoint.
import explainabilityRouter from "./src/server/routes/explainability.js";
// F.30 Aggregate Telemetry — privacy-preserving event aggregation for dashboards.
import aggregateTelemetryRouter from "./src/server/routes/aggregateTelemetry.js";
// Signaletics — signage compliance audits + evacuation path planning.
import signaleticsRouter from "./src/server/routes/signaletics.js";
// Control Comparator — A/B compare risk controls + failure library lookup.
import controlComparatorRouter from "./src/server/routes/controlComparator.js";
// Vendor Onboarding — vendor/contractor accreditation flow + observation escalation.
import vendorOnboardingRouter from "./src/server/routes/vendorOnboarding.js";
// AI Toggle — decide cloud/local/rules mode + drift detector on rule application.
import aiToggleRouter from "./src/server/routes/aiToggle.js";
// F.22 Lightning Training — context-triggered micro-modules (3-5 min).
import microtrainingRouter from "./src/server/routes/microtraining.js";
// Consultative Sale Playbook — Sprint 52 §170 (tier suggestion + objections + close prob).
import consultativeSaleRouter from "./src/server/routes/consultativeSale.js";
// Route Scoring — segment-level driving route risk + driver-route matching.
import routeScoringRouter from "./src/server/routes/routeScoring.js";
// JSA (Job Safety Analysis) — DS 76 art. 21 step-by-step task risk decomposition.
import jsaRouter from "./src/server/routes/jsa.js";
// Bowtie — risk analysis (threats × barriers × event × consequences).
import bowtieRouter from "./src/server/routes/bowtie.js";
// Checklist Builder — conditional-field + multi-signature checklist engine.
import checklistBuilderRouter from "./src/server/routes/checklistBuilder.js";
// Multi-Role Summary — single snapshot → tailored summary per audience.
import multiRoleSummaryRouter from "./src/server/routes/multiRoleSummary.js";
// Privacy Retention — Sprint 44 §125-128 (retention + consent + PII bucket routing).
import privacyRetentionRouter from "./src/server/routes/privacyRetention.js";
// Comms Drill — Sprint 53 §215-218 (emergency drill scoring + scheduling).
import commsDrillRouter from "./src/server/routes/commsDrill.js";
// Efficacy Verification — F.11 (30-day corrective-action follow-up).
import efficacyVerificationRouter from "./src/server/routes/efficacyVerification.js";
// Multi-Project Comparator — Sprint 41 F.27 (tenant-wide SST metrics).
import multiProjectRouter from "./src/server/routes/multiProject.js";
// Root Cause Investigation — Sprint K §191 (5-Why tree + Ishikawa 6M).
import rootCauseInvestigationRouter from "./src/server/routes/rootCauseInvestigation.js";
// Skill Gap — Sprint 51 §246-249 (gap analysis, training plans, polyvalence).
import skillGapRouter from "./src/server/routes/skillGap.js";
// Pricing Simulator — Sprint K §171-179 (tier estimation + break-even).
import pricingSimulatorRouter from "./src/server/routes/pricingSimulator.js";
// Billing downgrade — authoritative preview/export/soft-archive actions.
import tierDowngradeRouter from "./src/server/routes/tierDowngrade.js";
// F.23 Document Versioning — semver chains with immutability.
import documentVersioningRouter from "./src/server/routes/documentVersioning.js";
// Form Builder Advanced — Sprint 53 §263-268 (computed fields + cross-field validation + topo sort).
import formBuilderAdvancedRouter from "./src/server/routes/formBuilderAdvanced.js";
// Contingency Simulation — Sprint 52 §237-242 (scenario builder + tabletop evaluator).
import contingencySimulationRouter from "./src/server/routes/contingencySimulation.js";
// Retaliation Protection — Sprint K §211-213 (Ley Karin 21.643 anti-retaliation).
import retaliationProtectionRouter from "./src/server/routes/retaliationProtection.js";
// Portfolio Lessons — Sprint K §131-138 (project closure + lessons transfer).
import portfolioLessonsRouter from "./src/server/routes/portfolioLessons.js";
// Reputational Alerts — Sprint K §120 (external signal clustering + severity).
import reputationalAlertsRouter from "./src/server/routes/reputationalAlerts.js";
// Post-Training — Sprint K §85-89 (assessment scoring + spaced repetition + case studies).
import postTrainingRouter from "./src/server/routes/postTraining.js";
// AI Quality — Sprint K §G.4/§101-103 (AI audit log + human gating + override tracking).
import aiQualityRouter from "./src/server/routes/aiQuality.js";
// Geofence Permissions — pure UX decision (platform × perm states → recommended action).
import geofencePermissionsRouter from "./src/server/routes/geofencePermissions.js";
// Privacy Shield — PII classifier + compliance gap detector + retention reaper.
import privacyShieldRouter from "./src/server/routes/privacyShield.js";
// Upsell — Sprint K §116 (pain-based upsell suggestions).
import upsellRouter from "./src/server/routes/upsell.js";
// Deduplication — record deduplicator (worker / equipment / project / contractor).
import deduplicationRouter from "./src/server/routes/deduplication.js";
// Return-to-work — Sprint 49 §251-254 (assess fit / derivación mutualidad / RTW plan).
import returnToWorkRouter from "./src/server/routes/returnToWork.js";
// ROI Scenario Comparator — Sprint 53 §175 extendido (multi-scenario simulation).
import roiScenarioRouter from "./src/server/routes/roiScenario.js";
// Admin Burden + Automation Suggester — Sprint 51 §259-260.
import adminBurdenRouter from "./src/server/routes/adminBurden.js";
// Event Replay Audit Tool — Sprint 53 §147-152 (legal / compliance / DSAR).
import eventReplayRouter from "./src/server/routes/eventReplay.js";
// Tamper-Proof Audit Hash Chain — fatal investigations, Ley Karin, ISO 45001 §10.2.
import auditChainRouter from "./src/server/routes/auditChain.js";
// Horometro / Maintenance (equipos pesados — Sprint K Bloque 3 §3.6).
import horometroRouter from "./src/server/routes/horometro.js";
// External Audit Portal — Wire-orphan Bloque 3 §3.7 (token-based audit access).
import externalAuditPortalRouter from "./src/server/routes/externalAuditPortal.js";
// Auditoría Express Bundle — Sprint 39 Fase F.1 (PDF index for fiscalización folder).
import expressBundleRouter from "./src/server/routes/expressBundle.js";
// Research Mode — Sprint K §191-194 (root cause investigation: tree + comparator + failed control detector).
import researchModeRouter from "./src/server/routes/researchMode.js";
// Organizational Metrics — Sprint K §278-283 (silos / friction / closure / chronic / pressure).
import orgMetricsRouter from "./src/server/routes/orgMetrics.js";
// Analytics block (B18) — four orphaned routers: reports automation, safety
// metrics report, project comparator, predictive alerts. Their consumers
// (useReportsAutomation / useSafetyMetrics / useProjectComparator /
// usePredictiveAlerts) hit 404 until mounted.
import reportsAutomationRouter from "./src/server/routes/reportsAutomation.js";
import safetyMetricsRouter from "./src/server/routes/safetyMetrics.js";
import slaWatchRouter from "./src/server/routes/slaWatch.js";
import projectComparatorRouter from "./src/server/routes/projectComparator.js";
// Épica Rubros SII slice 4 — anonymous per-rubro benchmarks (k-anonymity).
import rubroBenchmarksRouter from "./src/server/routes/rubroBenchmarks.js";
import predictiveAlertsRouter from "./src/server/routes/predictiveAlerts.js";
import structuralLoadsRouter from "./src/server/routes/structuralLoads.js";
// Spaced Repetition (SM-2) — Sprint K §85-89 post-training learning retention.
import spacedRepetitionRouter from "./src/server/routes/spacedRepetition.js";
// Business Continuity — Sprint K §237-243 (SPOF detection / outage simulator / polyvalence plan).
import continuityRouter from "./src/server/routes/continuity.js";
// Circadian Rhythm + Alertness — Sprint K §256-257 (NIOSH windows + alertness scoring + shift rotation).
import circadianRouter from "./src/server/routes/circadian.js";
// Safety Performance Index — Sprint K §197-198 (ISO 45001 leading/lagging blend).
import safetyPerformanceRouter from "./src/server/routes/safetyPerformance.js";
// Communication Map — Sprint K §216-221 (channel map / escalation / contactability / failover).
import commsRouter from "./src/server/routes/comms.js";
// 5S Audit — Sprint K §227 (seiri/seiton/seiso/seiketsu/shitsuke scoring + zone ranking).
import fiveSRouter from "./src/server/routes/fiveS.js";
// Industrial Hygiene — Mifflin-St Jeor BMR + current-burn helpers.
import hygieneRouter from "./src/server/routes/hygiene.js";
// Mental Load (NASA-TLX) + per-worker Admin Burden — Sprint K §258-260.
import mentalLoadRouter from "./src/server/routes/mentalLoad.js";
// Regulatory Framework — ISO 45001 + 14 jurisdicciones (ADR 0014).
import regulatoryFrameworkRouter from "./src/server/routes/regulatoryFramework.js";
// Compliance block (B5) — legal-obligations calendar was orphaned; consumers
// useLegalCalendar / useLegalObligations hit 404. Paths /:projectId/legal-calendar/*.
import legalObligationsRouter from "./src/server/routes/legalObligations.js";
// Legal-unlock by dotación — re-evaluate headcount-triggered obligations
// (CPHS≥25 / Depto Prevención≥100) when the roster grows past onboarding.
// Path: POST /api/legal/:projectId/reconcile-obligations.
import legalReconcileRouter from "./src/server/routes/legalReconcile.js";
// Medical Catalogs (diagnoses ICD-10 + drugs ATC + anatomy DS 594) — Sprint 21 R.
import medicalCatalogsRouter from "./src/server/routes/medicalCatalogs.js";
// PIN Sign (firma por PIN sin biometría) — Sprint K F.25.
import pinSignRouter from "./src/server/routes/pinSign.js";
// Coach IA RAG — Bucket HH #90 (search / list-chunks / domain-prompt).
import coachRagRouter from "./src/server/routes/coachRag.js";
// QR Acknowledgement Sessions — Sprint 43 F.5 (HMAC + Firestore replay defense).
import qrAckRouter from "./src/server/routes/qrAck.js";
// AI Guardrails — Sprint K §155-160 (prompts versioned + citation + hallucination guard).
import aiGuardrailsRouter from "./src/server/routes/aiGuardrails.js";
// RACI Matrix — Sprint 53 §50-58 (R/A/C/I assignment + cross-matrix overload analysis).
import raciMatrixRouter from "./src/server/routes/raciMatrix.js";
// Behavior-Based Safety — Sprint K (anonymous observation + profile).
import bbsRouter from "./src/server/routes/bbs.js";
// Safety Posts — audited mural/safety_posts write endpoint (replaces client direct write).
import safetyPostsRouter from "./src/server/routes/safetyPosts.js";
// Critical Roles — Sprint K §271-275 (bus-factor + sustitutos + training plan).
import criticalRolesRouter from "./src/server/routes/criticalRoles.js";
// Non-Conformity engine — Sprint 49 §196-199 (NC↔action linkage + stage + patterns).
import nonConformityRouter from "./src/server/routes/nonConformity.js";
// Operational Change (MOC) — Sprint 39 F.J6 (declare / ack / revert / summary).
import changeMgmtRouter from "./src/server/routes/changeMgmt.js";
// Adoption Analytics — Sprint K §164-170 (module-adoption / funnel / churn / first-value).
import adoptionRouter from "./src/server/routes/adoption.js";
// Agenda + focus blocks + reminders + digests — Sprint K §201-207.
import agendaRouter from "./src/server/routes/agenda.js";
// Consistency Auditor — Sprint 39 Fase G.3 (12+ cross-module rules).
import consistencyRouter from "./src/server/routes/consistency.js";
// Prevention Cost Calculator — Sprint 39 J.3 (§117-118 non-compliance + ROI).
import costCalculatorRouter from "./src/server/routes/costCalculator.js";
// Billing block (B15) — prevention-cost scenarios was orphaned; consumer
// usePreventionCost hit 404. Paths /:projectId/cost/*.
import preventionCostRouter from "./src/server/routes/preventionCost.js";
// Universal expiration scanner — Sprint 39 B.9 (9 ExpirationKind buckets).
import expirationsRouter from "./src/server/routes/expirations.js";
// Fatigue Monitor — Sprint 39 I.4 (§65-67 DS 594 art. 102 + Ley 20.949).
import fatigueRouter from "./src/server/routes/fatigue.js";
// Escalation + SLA engine — Sprint 50 §206-210 (multi-level + breach detection).
import escalationRouter from "./src/server/routes/escalation.js";
// First Responder Map — Sprint 52 §219 (dispatch + coverage gaps).
import firstResponderMapRouter from "./src/server/routes/firstResponderMap.js";
// Contractors KPI + Acreditación — Sprint K §47-48, §90-91 (TRIR/LTIFR + ranking).
import contractorsRouter from "./src/server/routes/contractors.js";
// Evacuation headcount — Sprint 39 G.12 (QR-scan based + postmortem).
import evacuationRouter from "./src/server/routes/evacuation.js";
// Emergency block (B1) — persistent CRUD headcount surface (start/scan-qr/
// status/end). Complements evacuation.ts (stateless); was orphaned → the
// QR-scan headcount flow (useEvacuationHeadcount, EvacuationQRScanner) hit 404.
import evacuationHeadcountRouter from "./src/server/routes/evacuationHeadcount.js";
// Exception engine — Sprint 39 G.2 (controlled rule exceptions with validUntil).
import exceptionsRouter from "./src/server/routes/exceptions.js";
// Critical Controls — Sprint 39 I.2 (library + robustness + barriers + energy).
import criticalControlsRouter from "./src/server/routes/criticalControls.js";
// External Audit Portal — Sprint 39 H.1 (read-only token + scope + access logs).
import auditPortalRouter from "./src/server/routes/auditPortal.js";
// Driving telemetry — speedTrigger (haversine + mileage + brake detection).
import drivingRouter from "./src/server/routes/driving.js";
// Ergonomics REBA/RULA — canonical scoring per Hignett & McAtamney + McAtamney & Corlett.
import ergonomicsRouter from "./src/server/routes/ergonomics.js";
// Climate-Aware Scheduling — Sprint K §94 (proceed/controls/reschedule/suspend).
import climateAwareSchedulingRouter from "./src/server/routes/climateAwareScheduling.js";
// Meeting pack + briefing — Sprint 51 §188-190 (summary + supervisor pre-shift).
import meetingPackRouter from "./src/server/routes/meetingPack.js";
// Routing engines — A* path-finding + route climate assessment (NASA POWER + EONET).
import routingRouter from "./src/server/routes/routing.js";
// Protocols — IPER 5×5 + PREXOR auditory + TMERT MSD (Chilean MINSAL).
import protocolsRouter from "./src/server/routes/protocols.js";
// CEAL-SM/SUSESO — psychosocial risk surveillance (anonymous, k-gated).
import cealSmRouter from "./src/server/routes/cealSm.js";
// Portable worker history — Ley 19.628 + ADR 0012 compliant export.
import workerHistoryRouter from "./src/server/routes/workerHistory.js";
// Pricing calculator — Sprint K §172-179 (tier cost + comparison + ROI + PO).
import pricingCalculatorRouter from "./src/server/routes/pricingCalculator.js";
// Root cause classifier — Sprint 39 I.3 (§28 5-whys + 10-factor taxonomy + no-blame).
import rootCauseRouter from "./src/server/routes/rootCause.js";
// Read receipts (mandatory acknowledgement) — Sprint 39 G.1.
import readReceiptsRouter from "./src/server/routes/readReceipts.js";
import industryRulesRouter from "./src/server/routes/industryRules.js";
// Soft-blocking requirement gate — directive #2 compliant (never blocks machinery).
import softBlockingRouter from "./src/server/routes/softBlocking.js";
// Role-based dashboard views — Sprint 39 J.4 (worker / site_chief / prevention / management).
import roleViewsRouter from "./src/server/routes/roleViews.js";
// Safety talks topic suggester — context-aware daily talk recommendations.
import safetyTalksRouter from "./src/server/routes/safetyTalks.js";
// Emergency block (B1) — three routers were implemented but never mounted,
// so their consumers (useLoneWorker, useRefuges, useRestrictedZones) hit 404.
import loneWorkerRouter from "./src/server/routes/loneWorker.js";
import refugesRouter from "./src/server/routes/refuges.js";
import restrictedZonesRouter from "./src/server/routes/restrictedZones.js";
// Sprint K §106-108 — Excel importer endpoints (validate-only + commit).
import importRouter from "./src/server/routes/import.js";
import { setupBackgroundTriggers } from "./src/server/triggers/backgroundTriggers.js";
import {
  setupMaterializerListener,
  type MaterializerListenerHandle,
} from "./src/server/triggers/zettelkastenMaterializer.js";
import { setupRoleClaimsSync } from "./src/server/triggers/roleClaimsSync.js";
import { setupAssignedSitesSync } from "./src/server/triggers/assignedSitesSync.js";
import { setupHealthCheckInterval } from "./src/server/triggers/healthCheck.js";
import { makeSystemEventAuditor, setupSystemEngineTrigger } from "./src/server/triggers/systemEngineTrigger.js";
import { gracefulShutdown } from "./src/server/lifecycle.js";
import systemEventsRouter from "./src/server/routes/systemEvents.js";
// Sprint 35 audit P1 §1.3 — distributed lease so in-process cron jobs
// (env polling 10min, project safety 6h) only run on ONE Cloud Run
// replica per tick. Without this, every replica ran the tick
// independently, burning Firestore quota.
import { acquireLease } from "./src/services/scheduler/distributedLease.js";
// Sprint 35 audit P1 §1.3 — Cloud Scheduler endpoint for the weekly
// RLHF feedback aggregator (was orphaned after Sprint 32 B1).
import adminJobsRouter from "./src/server/routes/adminJobs.js";
// Sprint 32 Bucket TT — IoT device registration + MQTT broker boot.
import iotRouter from "./src/server/routes/iot.js";
// Phase 5 — Mesh signing key distribution (GET /api/mesh/key). Roots the
// offline mesh-packet HMAC trust in the Firebase-auth + project-membership chain.
import meshKeyRouter from "./src/server/routes/mesh.js";
// Sprint 35 F1 — Aptitude cert biometric generator (export-only, NO push to
// MUTUAL/SUSESO/IST per memory product_signing_no_blocking_directives).
import medicalAptitudeRouter from "./src/server/routes/medicalAptitude.js";
// Sprint K §23-24 — Control de Visitas + Inducción Express QR.
// Pure event registry in src/services/visitorControl; route is the I/O wrapper.
import visitorsRouter from "./src/server/routes/visitors.js";
// claude/mqtt-wire (2026-06) — real MQTT → telemetry_events bridge. Config,
// device-registration gate, fault isolation and lifecycle all live in the
// trigger module; absent MQTT_BROKER_URL ⇒ bridge cleanly OFF (logged once).
import {
  startMqttTelemetryBridge,
  type MqttBridgeHandle,
} from "./src/server/triggers/mqttTelemetryBridge.js";
// firebase-admin v14 removed the legacy namespace API (`admin.firestore()`, `admin.auth()`, ...).
// To preserve call sites that used `admin.firestore()`, `admin.apps`, etc. without a sweeping
// rewrite, build a small `admin` facade that re-exports the modular API under the legacy names.
// This is a transitional shim: new code should import directly from the subpaths.
import { getApps, initializeApp, applicationDefault, getApp } from "firebase-admin/app";
import { getFirestore as _getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import { getAuth as _getAuth } from "firebase-admin/auth";
import { getMessaging as _getMessaging } from "firebase-admin/messaging";
import { getStorage as _getStorage } from "firebase-admin/storage";

const admin = {
  apps: getApps(),
  initializeApp,
  credential: { applicationDefault },
  app: getApp,
  firestore: (app?: unknown, databaseId?: string) =>
    databaseId ? _getFirestore(app as never, databaseId) : _getFirestore(app as never),
  auth: _getAuth,
  messaging: _getMessaging,
  storage: (app?: unknown) => _getStorage(app as never),
  FieldValue,
  Timestamp,
};
// Make `admin.apps` track live apps (getApps() returns a snapshot, so any
// initializeApp() call AFTER this shim is built wouldn't be reflected here).
// We patch apps into a getter that re-reads getApps() each access.
Object.defineProperty(admin, 'apps', {
  get() { return getApps(); },
  configurable: true,
});

import fs from 'fs';
// [P0] Secret redaction for error-handler URLs (health-vault share legacy
// path form + generic token-in-path segments).
import { redactSensitiveUrl } from './src/utils/redactSensitiveUrl.js';
// `googleapis` import removed in Round 17 R2 Phase 2 — its sole use was the
// Google Play Developer API client, which moved to billing.ts.
// `GoogleGenAI` import removed in Round 19 R2 Phase 4 — only /api/ask-guardian
// and /api/gemini consumed it, both now in src/server/routes/gemini.ts.

dotenv.config();

// Round 14 — Removed routes flagged dead by A1 audit AND cross-tenant
// exploitable by A5: /api/erp/sync-workers, /api/comite/alert-email,
// /api/reports/daily-email, /api/projects/:projectId/health-check.
// Future re-introduction must use assertProjectMember.
// AUDIT-2026-06: health-check reintroduced WITH assertProjectMember in
// src/server/routes/projectHealth.ts (its consumer ProjectHealthCheck.tsx
// had survived the removal and was POSTing into a 404).

// Round 14 (A6 audit) -> hard fail in production. The OAuth token store
// uses envelope encryption with a Key Encryption Key resolved by
// `KMS_ADAPTER` (see src/services/security/kmsAdapter.ts). Dev may use
// `in-memory-dev`; production must use `cloud-kms` plus KMS_KEY_RESOURCE_NAME.
const _kmsPreflight = validateKmsBootConfig(process.env);
for (const warning of _kmsPreflight.warnings) {
  console.warn(`[boot] WARNING: ${warning}`);
}
if (!_kmsPreflight.ok) {
  for (const error of _kmsPreflight.errors) {
    console.error(`[boot] FATAL: ${error}`);
  }
  process.exit(1);
}

// Discovery 2026-08-17 (ticket 3bfaa66d-...): WebpayAdapter.resolveOptions()
// falls back silently to Transbank's "Tienda de Integración" sandbox when
// WEBPAY_COMMERCE_CODE or WEBPAY_API_KEY are missing. In production this
// routes real customer transactions to the sandbox — cards are NOT charged,
// but the UI shows "pago exitoso". Failure mode is silent. This preflight
// mirrors the kmsPreflight contract: at boot, if NODE_ENV=production and the
// Webpay env vars are missing, the process exits 1 with a FATAL log. The
// WebpayAdapter code is unchanged — its sandbox default is still correct
// for dev/CI.
const _webpayPreflight = validateWebpayBootConfig(process.env);
for (const warning of _webpayPreflight.warnings) {
  console.warn(`[boot] WARNING: ${warning}`);
}
if (!_webpayPreflight.ok) {
  for (const error of _webpayPreflight.errors) {
    console.error(`[boot] FATAL: ${error}`);
  }
  process.exit(1);
}

// Discovery 2026-10-29 (ticket 409aa66d-..., PR #1883 image probes): without
// any ADC the server boots and then dies with an unhandled rejection
// (google-auth NO_ADC_FOUND) from the background subscriptions. ADC is a
// runtime requirement of every firebase-admin path (applicationDefault()).
// This preflight mirrors the kms/webpay contract: at boot, if NODE_ENV=production
// and no ADC is resolvable (env var pointing at a well-formed key file, or a
// GCP-managed runtime providing Workload Identity), the process exits 1 with a
// FATAL log instead of crashing later from a background listener. It checks
// presence/shape only — it never fetches tokens.
const _adcPreflight = validateAdcBootConfig(process.env);
for (const warning of _adcPreflight.warnings) {
  console.warn(`[boot] WARNING: ${warning}`);
}
if (!_adcPreflight.ok) {
  for (const error of _adcPreflight.errors) {
    console.error(`[boot] FATAL: ${error}`);
  }
  process.exit(1);
}

// Sentry initialization — must happen as early as possible, before any
// Express middleware so unhandled errors anywhere in the boot path are
// captured. Silent no-op when SENTRY_DSN isn't set; see OBSERVABILITY.md
// §1 (fall-back policy) for why a missing DSN is not fatal.
// Sprint 22 Bucket AA — OpenTelemetry tracing init. No-op when the SDK
// packages aren't installed; emits structured logs as a fallback so the
// pattern is in code from day one. See tracing.ts for the bootstrap
// contract and the OTLP exporter env-var list.
initTracing('praeventio-guard').catch((err) => {
  console.warn('[observability] tracing init failed (continuing without it):', err);
});

try {
  sentryAdapter.init({
    dsn: process.env.SENTRY_DSN,
    environment: (process.env.NODE_ENV === 'production'
      ? 'production'
      : process.env.NODE_ENV === 'staging'
        ? 'staging'
        : 'development') as 'production' | 'staging' | 'development',
    release: process.env.SENTRY_RELEASE ?? process.env.APP_VERSION ?? 'dev',
    sampleRate: process.env.SENTRY_TRACES_SAMPLE_RATE
      ? Number(process.env.SENTRY_TRACES_SAMPLE_RATE)
      : 0.1,
  });
} catch (err) {
  console.warn('[observability] Sentry init failed (continuing without it):', err);
}

// Sprint 25 (CI fix) — fallback so module load doesn't crash when the
// secret isn't in env (CI smoke + local dev). Real sends will surface
// an upstream "invalid key" instead of a boot crash.
const resend = new Resend(process.env.RESEND_API_KEY ?? 're_ci_placeholder');

// Read Firebase Config once at startup FIRST
let firebaseConfig: { projectId?: string; firestoreDatabaseId?: string } | null = null;
try {
  const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  if (fs.existsSync(configPath)) {
    firebaseConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  }
} catch (error) {
  console.error("Failed to read firebase-applet-config.json at startup:", error);
}

// Initialize Firebase Admin
try {
  // E2E/emulator detection. The Firestore emulator namespaces data by projectId
  // and only serves the DEFAULT database. The test seed (tests/e2e/fixtures/
  // seed.ts) writes under GOOGLE_CLOUD_PROJECT (= demo-test) on the default DB.
  // To let Express read what the seed wrote, honor that projectId and skip the
  // named-database override whenever FIRESTORE_EMULATOR_HOST is set. This is
  // NEVER true in production (the env var is only set by the E2E harness), so
  // the prod path below is unchanged.
  const usingFirestoreEmulator = !!process.env.FIRESTORE_EMULATOR_HOST;

  if (!admin.apps.length) {
    const initConfig: any = {};
    // Under the Firestore emulator, skip applicationDefault(): with no ADC it
    // probes the GCE metadata server on the first Firestore op and blocks ~6s
    // (the metadata timeout) before falling back — enough to push a life-safety
    // SOS write past the client's 7s fail-fast (and time out the E2E). The
    // emulator needs no real credential; firebase-admin uses its emulator stub.
    if (!usingFirestoreEmulator) {
      initConfig.credential = admin.credential.applicationDefault();
    }
    // Under the Firestore emulator, initialize admin with GOOGLE_CLOUD_PROJECT —
    // the project the E2E seed (firebase-admin) and the browser client both
    // target — so all three share ONE emulator namespace. Using the
    // applet-config projectId here points the server at a different (empty)
    // emulator project, so every membership/Firestore read fails (403). In
    // production (no emulator) the applet-config projectId stays authoritative.
    const adminProjectId = usingFirestoreEmulator
      ? process.env.GOOGLE_CLOUD_PROJECT || firebaseConfig?.projectId
      : firebaseConfig?.projectId;
    if (adminProjectId) {
      initConfig.projectId = adminProjectId;
    }
    admin.initializeApp(initConfig);
  }

  // Override admin.firestore() to always return the correct database instance.
  // Skipped under the Firestore emulator: the emulator and the E2E seed/client
  // all use the default database, so applying the named-DB override would point
  // the server at a different (empty) DB than where the data lives, hanging
  // every Firestore op. In production FIRESTORE_EMULATOR_HOST is never set, so
  // the named DB is selected exactly as before.
  if (
    !usingFirestoreEmulator &&
    firebaseConfig?.firestoreDatabaseId &&
    firebaseConfig.firestoreDatabaseId !== '(default)'
  ) {
    const originalFirestore = admin.firestore;
    const { getFirestore } = await import('firebase-admin/firestore');

    const databaseId = firebaseConfig.firestoreDatabaseId;
    const firestoreWrapper = () => getFirestore(admin.app(), databaseId);
    Object.assign(firestoreWrapper, originalFirestore);

    Object.defineProperty(admin, 'firestore', {
      get: () => firestoreWrapper,
      configurable: true
    });

    console.log(`✅ Firebase Admin configured for databaseId: ${firebaseConfig.firestoreDatabaseId}`);
  }
} catch (error) {
  if (process.env.NODE_ENV === 'production') {
    console.error("FATAL: Firebase Admin initialization failed in production.", error);
    process.exit(1);
  } else {
    console.warn("Firebase Admin initialization failed. Auth middleware will not work.", error);
  }
}

// Google Play Developer API client (playAuth + playDeveloperApi) moved to
// src/server/routes/billing.ts in Round 17 R2 Phase 2 split — only the
// /api/billing/verify and /api/billing/webhook handlers consume it.

const app = express();
configureTrustProxy(app);
const PORT = Number(process.env.PORT) || 57335;

// CORS whitelist — Bug 2 (Bundle-Verify-2026-08-27).
// Frontend and API live on the same host (`app.praeventio.net` in prod),
// so same-origin covers the normal case. This middleware is defense in
// depth for subdomains, mobile shells, and dev. Whitelist is explicit;
// credentials-enabled means we cannot use `*`. See src/server/middleware/cors.ts.
import { applyCors } from "./src/server/middleware/cors.js";
applyCors(app);

// `safeSecretEqual` extracted to src/server/middleware/safeSecretEqual.ts in
// Round 16 R5 Phase 1 split.

// Security Middleware
//
// Sprint 20 eleventh wave Bucket D — `securityHeaders` runs BEFORE helmet so
// our CSP/X-Frame-Options/Permissions-Policy/HSTS directives win for the
// headers we explicitly set. Helmet still provides the headers we don't
// override (X-DNS-Prefetch-Control, X-Permitted-Cross-Domain-Policies,
// Origin-Agent-Cluster, etc.). Mounted ABOVE auth/routes so 404s and
// unauthenticated error paths still carry the headers.
//
// Sprint 20 13th wave Bucket C — helmet's `contentSecurityPolicy` is now
// DISABLED. Reason: helmet's CSP overwrote our per-request nonce-bearing
// header with a static directive set every response, defeating the nonce
// migration. The canonical CSP source of truth is now exclusively
// `src/server/middleware/securityHeaders.ts` (per `docs/security/csp-policy.md`).
// Helmet still runs for its other defaults; only the CSP plugin is off.
app.use(securityHeaders);

app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false
}));

// ─── Sprint 22 Bucket AA — Request ID + log context propagation ──────────
//
// Every inbound request gets a stable identifier (X-Request-ID, echoed
// to the client). The id is generated server-side when the client
// doesn't supply one. We bind it to `runWithRequestContext` so any
// `logger.*` call inside the handler chain — including deep helpers
// that don't accept a request_id parameter — is auto-tagged with
// `request_id`. The trace_id (when OTel is wired) is bound the same way.
//
// Mounted ABOVE the rate limiter / verifyAuth / body parsers so even
// 429 / 401 / 400 paths carry the id. The header bound on the response
// gives ops engineers a stable token to search for in Cloud Logging.
const REQUEST_ID_HEADER = 'X-Request-ID';
const REQUEST_ID_REGEX = /^[A-Za-z0-9_\-:.]{1,128}$/;
app.use((req, res, next) => {
  const incoming = req.header(REQUEST_ID_HEADER);
  const requestId =
    incoming && REQUEST_ID_REGEX.test(incoming)
      ? incoming
      : crypto.randomUUID();
  (req as any).requestId = requestId;
  res.setHeader(REQUEST_ID_HEADER, requestId);
  // Pull the active trace id (when OTel resolves) so logs and Sentry
  // events can be cross-referenced with the trace backend.
  const traceId = getActiveTraceId() ?? undefined;
  runWithRequestContext({ requestId, traceId }, () => next());
});

// Sprint 21 — Bucket G: Universal Links (iOS) + App Links (Android).
//
// Apple's CDN and Google's Digital Asset Links validator both require:
//   1. HTTPS (no redirects).
//   2. `Content-Type: application/json` exactly.
//   3. The AASA file MUST NOT have a `.json` extension. The default
//      `express.static` MIME lookup would mis-serve it as
//      `application/octet-stream`, so we override the type explicitly.
//
// Mounted ABOVE the `/api/` rate limiter (`app.use("/api/", limiter)`
// further down) — these endpoints are unauthenticated and may be polled
// by Apple's `swcutil` or Google's validator dozens of times during
// store review. They also live OUTSIDE `/api/` so they would not be
// rate-limited anyway, but mounting early makes the intent obvious and
// guarantees no future global middleware accidentally swallows them.
//
// In dev (Vite middleware mode), these explicit handlers also win over
// Vite's static `public/` serving because Express runs them first.
// iOS Universal Links (AASA) — tarea P1 universal-links. Apple swcutil +
// las CDN comunes IGNORAN el AASA si: no llega status 200 directo (un
// redirect 30x cuenta), el content-type no es application/json, o el
// servidor no emite Cache-Control. Garantizamos los tres acá.
// codeql[js/missing-rate-limiting] — static public file, 1h Cache-Control, no state/DB/auth; polling by Apple/Google validators is expected and cheap. Mounted above /api/ limiter by design.
app.get('/.well-known/apple-app-site-association', (_req, res) => {
  res.type('application/json');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(
    path.resolve(process.cwd(), 'public/.well-known/apple-app-site-association'),
    { dotfiles: 'allow' },
  );
});
// codeql[js/missing-rate-limiting] — static public file, 1h Cache-Control, no state/DB/auth; polling by Apple/Google validators is expected and cheap. Mounted above /api/ limiter by design.
app.get('/.well-known/assetlinks.json', (_req, res) => {
  res.type('application/json');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(
    path.resolve(process.cwd(), 'public/.well-known/assetlinks.json'),
    { dotfiles: 'allow' },
  );
});

// SEO: serve robots.txt and sitemap.xml with correct MIME types so crawlers
// read real directives instead of the SPA shell. Same pattern as .well-known:
// explicit sendFile mounted above the Vite/SPA middleware.
// codeql[js/missing-rate-limiting] — static public file, no state/DB/auth; crawler + health-check traffic is expected and cheap. Mounted above /api/ limiter by design.
app.get('/robots.txt', (_req, res) => {
  res.type('text/plain');
  res.sendFile(path.resolve(process.cwd(), 'public/robots.txt'));
});
// codeql[js/missing-rate-limiting] — static public file, no state/DB/auth; crawler + health-check traffic is expected and cheap. Mounted above /api/ limiter by design.
app.get('/sitemap.xml', (_req, res) => {
  res.type('application/xml');
  res.sendFile(path.resolve(process.cwd(), 'public/sitemap.xml'));
});
// Read once at boot so /llms.txt performs zero per-request disk I/O (CodeQL js/missing-rate-limiting).
let llmsTxtContent: string | null = null;
try {
  llmsTxtContent = fs.readFileSync(path.resolve(process.cwd(), 'public/llms.txt'), 'utf8');
} catch {
  llmsTxtContent = null;
}
app.get('/llms.txt', (_req, res) => {
  if (!llmsTxtContent) {
    res.status(404).type('text/plain').send('Not found');
    return;
  }
  res.type('text/markdown; charset=utf-8').send(llmsTxtContent);
});

// Public health probe for Cloud Run / Marketplace listing health checks.
// Mounted AFTER helmet (so CSP headers apply) but BEFORE the /api/ rate
// limiter and verifyAuth — Cloud Run probes hit this endpoint frequently
// and without an auth token, so it must remain unauthenticated and
// unthrottled. Handler extracted to src/server/routes/health.ts in
// Round 16 R5 Phase 1 split. Final path is preserved: GET /api/health.
app.use("/api", healthRouter);
// Sprint 26 Bucket VV — HealthVault QR. The /view/:id/:secret subroute is
// PUBLIC (médico que escanea no tiene cuenta) y trae su propio limiter
// por IP. Mount BEFORE el limiter global de /api/* para no consumir el
// presupuesto compartido del paciente.
app.use("/api/health-vault", healthVaultProfessionalRouter);
app.use("/api/health-vault", healthVaultRouter);
app.use("/api/health-professionals", healthProfessionalsRouter);
// §2.28 (2026-05-21) — `/api/photogrammetry` removido (server-side COLMAP
// descartado). Toda la lógica de mesh generation vive ahora on-device
// (WebXR + Three.js client-side). Si futuro un cliente B2D enterprise
// solicita server-side photogrammetry con budget propio, reintroducir
// este router como add-on opt-in, NUNCA en core.
// Sprint 27 (audit H20) — mount the maintenance reaper. The handler is
// gated by SCHEDULER_SHARED_SECRET (constant-time bearer compare) so
// public ingress can't trigger it without the secret.
app.use("/api/maintenance", maintenanceRouter);
// AUDIT-2026-06 A.1 — reintroduces the Round 14-removed health-check with
// the mandated assertProjectMember gate (ProjectHealthCheck.tsx consumer
// survived the removal and was POSTing into a 404).
app.use("/api/projects", projectHealthRouter);
app.use("/api/projects", documentsRouter);
// 2026-05-15 — BCN snapshot endpoint para BunkerManager offline. Fetcha
// leyes REALES desde la Biblioteca del Congreso Nacional. Cacheado 1h.
// Public (no requiere auth) porque las leyes son contenido público —
// pero compartirá el limiter global /api/ para evitar abuse.
app.use("/api/bcn", bcnRouter);
// Sprint 35 audit P1 §1.3 — Cloud Scheduler endpoint for the weekly
// `aggregateAiFeedback` job (Sprint 32 B1 left it orphan with no
// trigger). Gated by SCHEDULER_SHARED_SECRET like /api/maintenance.
app.use("/api/admin/jobs", adminJobsRouter);

// Sprint 20 twelfth wave Bucket A (TM-I05) — CSP violation reports.
//
// Mounted ABOVE `verifyAuth` because browsers fire these reports without
// any auth context (the violation can happen pre-login). We do not let
// them count against the global `/api/` 100 req / 15 min bucket either —
// a noisy violation rate from one tenant must not starve real traffic
// from another.
//
// Per-IP throttle of 50 req/min keeps this endpoint cheap for an attacker
// to flood; cheap to flood at this rate but easy to drown in noise. The
// route MUST come BEFORE the global `app.use("/api/", limiter)` line so
// the cspReport-only limiter is the one that fires.
//
// Body parser scope: `express.json({ type: ['application/csp-report',
// 'application/json'] })` only on this single route, so the global
// `express.json({ limit: '64kb' })` further down stays narrow. Browsers
// ship reports as `application/csp-report`, but we accept JSON too in
// case a tester runs it via curl.
// Sprint 39 audit fix — Firestore-backed store si Firebase Admin está
// inicializado (multi-instance safe). En dev sin Firebase, cae a
// MemoryStore default (acceptable para single-process).
function makeRateLimitStore(prefix: string) {
  if (admin.apps.length === 0) return undefined;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return makeFirestoreRateLimitStore(admin.firestore(), { prefix }) as any;
  } catch {
    return undefined;
  }
}

const cspReportLimiter = rateLimit({
  windowMs: 60_000,
  max: 50,
  // Per-IP key — the request is unauthenticated, so uid is unavailable.
  // `ipKeyGenerator` normalises IPv6 into /64 buckets so a single client
  // cannot bypass the limit by hopping addresses inside its prefix.
  keyGenerator: (req) => ipKeyGenerator(req.ip ?? '') || 'unknown',
  standardHeaders: true,
  legacyHeaders: false,
  // 204 even on rate-limit so the browser does not retry — it never reads
  // a body for csp-report POSTs anyway.
  statusCode: 204,
  message: '',
  store: makeRateLimitStore('csp:'),
});
app.post(
  '/api/csp-report',
  cspReportLimiter,
  express.json({
    // Browsers honour either MIME — accept both so tests + real traffic
    // both land on the JSON parser. The 16kb cap is tight: a real CSP
    // report is well under 1 KB; anything larger is a flood.
    type: ['application/csp-report', 'application/json'],
    limit: '16kb',
  }),
  cspReportHandler,
);

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // Limit each IP to 100 requests per windowMs
  standardHeaders: true,
  legacyHeaders: false,
  message: "Too many requests from this IP, please try again after 15 minutes",
  // E2E full-stack: the whole Playwright suite funnels every spec's API
  // traffic through ONE runner IP, blowing this 100/15min bucket before the
  // alphabetically-last specs run (webauthn-challenge asserted 401 and got
  // 429 — CI-only, since a filtered local run starts a fresh bucket). Skip
  // ONLY under E2E_MODE outside production — the prod cap is untouched, and
  // NODE_ENV=production + E2E_MODE=1 is already a fatal boot error
  // (verifyAuth startup guard). Same pattern as sosLimiter (#1196).
  skip: () => process.env.E2E_MODE === '1' && process.env.NODE_ENV !== 'production',
  // Sprint 39 audit fix — Firestore-backed para multi-replica.
  store: makeRateLimitStore('api:'),
});

// Sprint 23 Bucket BB — B2D public API mounted BEFORE the global `/api/`
// IP rate limiter so paid B2D tiers (50–100 req/sec on Pro) are not
// crushed by the 100/15min IP cap that protects the tenant surface. The
// router carries its own express.json() + b2dFreeLimiter + b2dAuth chain,
// and DOES NOT route through `verifyAuth` (Firebase ID tokens) — B2D
// integrators authenticate via static `Bearer pk_*` API keys.
//
// Privacy boundary (PRICING.md §9.3): the entire B2D surface NEVER reads
// tenant Zettelkasten data. Audited per-route in src/server/routes/b2d/.
app.use("/api/b2d/v1", b2dApiRouter);

// Sprint 36 — Auto-OpenAPI surface (public, no auth, cached 1h). Mounted
// BEFORE the global /api/ rate limiter so integrator tooling never hits
// the bucket. Path: /api/openapi.json + /api/openapi.html.
app.use("/api", openapiRouter);

app.use("/api/", limiter);

// `geminiLimiter` extracted to src/server/middleware/limiters.ts in
// Round 16 R5 Phase 1 split.

const sessionSecret = (() => {
  const fromEnv = process.env.SESSION_SECRET;
  if (fromEnv) return fromEnv;
  if (process.env.NODE_ENV === 'production') {
    throw new Error("FATAL ERROR: SESSION_SECRET is not defined in production environment.");
  }
  const generated = crypto.randomBytes(32).toString('hex');
  console.warn(
    "⚠️  SESSION_SECRET not set — generated a random one for this dev session.\n" +
    "   Sessions will not survive a server restart. Set SESSION_SECRET in .env.local for stable dev sessions."
  );
  return generated;
})();

// Default 64kb body limit. Routes that legitimately need larger bodies (e.g.,
// PDF generation with embedded report content) opt-in with a per-route limit
// applied before the global parser short-circuits on req.body presence.
// `largeBodyJson` extracted to src/server/middleware/largeBodyJson.ts in
// Round 16 R5 Phase 1 split.
app.use((req, res, next) => {
  // Per-route override for endpoints that legitimately need >64kb payloads.
  if (req.path === '/api/reports/generate-pdf') {
    return largeBodyJson(req, res, next);
  }
  return next();
});
app.use(express.json({ limit: '64kb' }));
app.use(cookieParser());
// Sprint 39 audit fix — persist sessions in Firestore when Firebase Admin
// está inicializado. Si no (dev sin credenciales), cae a MemoryStore default
// — aceptable para single-process. En prod multi-replica esto es OBLIGATORIO
// porque MemoryStore se pierde el state OAuth entre callback y request si
// caen en pods distintos.
let sessionStore: session.Store | undefined;
try {
  // In production a store-init failure (or missing Admin) is fail-closed: the
  // resolver throws and we refuse to boot rather than silently degrade to
  // MemoryStore (which loses OAuth state across Cloud Run instances).
  sessionStore = resolveSessionStore({
    isProduction: process.env.NODE_ENV === 'production',
    adminInitialized: admin.apps.length > 0,
    makeStore: () => makeFirestoreSessionStore(admin.firestore()),
  });
  // eslint-disable-next-line no-console
  console.log(
    sessionStore
      ? '✅ Session store: Firestore (multi-instance safe)'
      : '⚠ Session store: MemoryStore (dev only — NOT safe for multi-instance prod)',
  );
} catch (err) {
  console.error('FATAL:', (err as Error)?.message ?? err);
  process.exit(1);
}

app.use(session({
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  store: sessionStore,
  cookie: {
    secure: process.env.NODE_ENV === "production",
    sameSite: 'lax',
    httpOnly: true
  }
}));

// `verifyAuth` extracted to src/server/middleware/verifyAuth.ts in
// Round 16 R5 Phase 1 split. Imported at the top of this file.

// `UID_REGEX` moved with the admin endpoints into
// src/server/routes/admin.ts in Round 16 R5 Phase 1 split.

// Privileged admin endpoints extracted to src/server/routes/admin.ts in
// Round 16 R5 Phase 1 split. Final paths preserved: POST /api/admin/set-role
// and POST /api/admin/revoke-access.
app.use("/api/admin", adminRouter);

// Sprint 23 Bucket CC — B2D admin panel backend (key CRUD + MRR/ARR/churn).
// Mounted at /api/admin/b2d so the same admin-role gate semantics apply
// (each endpoint inside b2dAdminRouter calls assertAdmin internally —
// matches admin.ts pattern).
app.use("/api/admin/b2d", b2dAdminRouter);

// Round 19 R2 Phase 4 split — POST /api/ask-guardian + POST /api/gemini
// extracted to src/server/routes/gemini.ts. The whitelisted action set
// lives with the route. Mounted at /api so the router can declare both
// sibling paths verbatim.
app.use('/api', geminiRouter);
// Sprint 32 Bucket UU — RLHF feedback loop. Mounted under /api/ai.
app.use('/api/ai', aiFeedbackRouter);

// Round 19 R2 Phase 4 split — POST /api/reports/generate-pdf extracted to
// src/server/routes/reports.ts. The per-route 1MB body limit short-circuit
// stays in this file (above) because it MUST run before the global
// `express.json({ limit: '64kb' })` parser.
app.use('/api', reportsRouter);

// Sprint 28 Bucket B6 — SUSESO DIAT/DIEP form generation. Mounted under
// `/api/suseso` so verify/:folio resolves cleanly from the QR codes embedded
// in printed PDFs. Closes audit hallazgo H28 (P1).
app.use('/api/suseso', susesoRouter);
// Sprint 49 D.8.a — mirror the public verify endpoint under `/api/public/...`
// so it can be allow-listed at the WAF/CDN tier without exposing the
// admin-gated `/api/suseso/*` surface. The router lookup for the same path
// is idempotent — GET /verify/:folio resolves identically from both mounts.
app.use('/api/public/suseso', susesoRouter);

// OAuth Configuration (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / SCOPES) and
// the 8 Google OAuth endpoints (calendar, fitness, drive, unlink, /url +
// /callback for primary + drive + the root-mounted /auth/google/callback)
// were extracted to src/server/routes/oauthGoogle.ts in Round 18 Phase 3
// split. Mounts live below alongside the audit/push routers.

// Server-side audit log writer. Replaces direct client `addDoc(collection(db,
// 'audit_logs'), ...)` calls — those are now denied by firestore.rules
// (audit_logs:create:false) to prevent self-fabrication of audit entries.
// Handler extracted to src/server/routes/audit.ts in Round 16 R5 Phase 1
// split. Final path preserved: POST /api/audit-log.
app.use("/api", auditRouter);

// Round 17 R3 — FCM push token registration. Closes the R15/R16 mobile
// loop: the Capacitor push plugin acquires a device token at runtime and
// calls POST /api/push/register-token so the server can `arrayUnion` it
// onto users/{uid}.fcmTokens for targeted notifications. Audit row logs
// `{ platform }` only — the raw token is a credential and MUST NOT leak
// into the append-only audit_logs trail.
app.use("/api/push", pushRouter);

// Round 18 Phase 3 split: 8 Google OAuth endpoints (unlink, /api/auth/google
// /url, /auth/google/callback, /api/calendar/list, /api/calendar/sync,
// /api/fitness/sync, /api/drive/auth/url, /api/drive/auth/callback) extracted
// to src/server/routes/oauthGoogle.ts. Two mounts because /auth/google
// /callback is registered with Google Cloud Console at a fixed path.
app.use('/api', oauthGoogleApiRouter);
app.use('/auth', oauthGoogleAuthRouter);

// Round 19 R2 Phase 4 split — IoT telemetry ingestion + per-tenant secret
// rotation extracted to src/server/routes/telemetry.ts. Final paths
// preserved: POST /api/telemetry/ingest, POST /api/admin/iot/rotate-secret.
// The `IOT_TYPE_ALLOWLIST` and `lookupTenantIotSecret` helper moved with
// the route.
app.use('/api', telemetryRouter);

// Round 19 R2 Phase 4 split — long-tail handlers (legal/check-updates,
// erp/sync, seed-glossary, seed-data, environment/forecast) extracted to
// src/server/routes/misc.ts. Mounted here so the global /api/* limiter
// and JSON parser still gate them.
app.use('/api', miscRouter);
// Sprint 15 — organic structure (Crew/Process/Task) write endpoints.
app.use('/api', organicRouter);
// Sprint 15 — daily Wisdom Capsule summary endpoint.
app.use('/api', wisdomCapsuleRouter);

// ─── Project Invitation System (Round 18 Phase 3 — moved) ─────────────────
// 6 endpoints (POST /api/projects/:id/invite, GET /api/projects/:id/members,
// DELETE /api/projects/:id/members/:uid, DELETE /api/projects/:id/invite,
// GET /api/invitations/info/:token, POST /api/invitations/:token/accept)
// plus the `buildInviteEmailHtml` helper extracted to
// src/server/routes/projects.ts. Two routers because URLs span /api/projects
// and /api/invitations.
app.use('/api/projects', projectsRouter);
app.use('/api/invitations', invitationsRouter);
app.use('/api/personal-passports', personalPassportRouter);
app.use('/api/tier-downgrade', tierDowngradeRouter);

// Bloque E3 — audited, server-side normatives seed (POST /api/normatives/seed).
// Replaces the client `addDoc` seed that wrote the public legal-library
// metadata without an audit_logs row (CLAUDE.md #3). Admin-gated, idempotent.
app.use('/api/normatives', normativesRouter);
// Authenticated application bridge to internal MCP SDK; not a public MCP HTTP transport.
app.use('/api/mcp', mcpAppRouter);

// Round 19 R2 Phase 4 split — gamification (points/leaderboard/check-medals)
// + AI Safety Coach (coach/chat with assertProjectMemberFromBody guard)
// extracted to src/server/routes/gamification.ts. Final paths preserved.
app.use('/api', gamificationRouter);

// Sprint 11 — POST /api/zettelkasten/nodes. Persists Bernoulli-driven
// risk nodes from the 4 client integrations (HazmatStorageDesigner,
// StructuralCalculator, VisionAnalyzer, BioAnalysis) with audit trail.
// Reuses verifyAuth + assertProjectMember + zettelkastenWriteLimiter.
app.use('/api/zettelkasten', zettelkastenRouter);

// SystemEngine — POST /api/system-events/emit. Server-side emit endpoint
// so clients without direct Firestore write rights can publish to the
// bus. Verified token's tenant claim is the authoritative tenantId; any
// mismatch with the body tenantId is rejected.
app.use('/api/system-events', systemEventsRouter);

// Sprint 12 — POST /api/commute/{start,sample,end}. Server-side mirror of
// the client `useCommuteSession` writes for accidente-de-trayecto (Ley
// 16.744 SUSESO). Member-guarded + per-uid rate limited.
app.use('/api/commute', commuteRouter);

// Sprint 14 — POST /api/emergency/sos. Worker-initiated SOS alert
// (SOSButton 3s long-press) writes a tenants/{tenantId}/emergency_alerts/{id}
// row and fans out an FCM push to every supervisor/gerente/prevencionista
// member of the project. notify-brigada (defined inline below) is left in
// place; the new router only owns /sos so the two paths can coexist.
app.use('/api/emergency', emergencyRouter);

// Sprint 33 wire W4 — POST /api/incidents/report.
// verifyAuth + idempotencyKey + Zod validate. Persiste el reporte bajo
// tenants/{tenantId}/projects/{projectId}/incidents/{incidentId} con uid
// SIEMPRE desde req.user (no body) y dispara awardXp positivo según tipo.
app.use('/api/incidents', incidentsRouter);

// Sprint 17a — POST /api/cad/convert-dwg (stub; Sprint 18 wires ODA File
// Converter server-side so the frontend can stay MIT-only — see ADR 0002).
app.use('/api/cad', cadRouter);

// Sprint 32 Bucket TT — IoT device registration. Mounted under /api/iot
// so the surface stays separate from /api/telemetry/ingest (gateway HMAC
// path) and /api/admin/iot/rotate-secret (admin-only).
app.use('/api/iot', iotRouter);

// Phase 5 — Per-project mesh signing key (GET /api/mesh/key?projectId=).
// verifyAuth + assertProjectMember gate; mints the key lazily and audits each
// fetch. Life-safety: NOT tier-gated (CLAUDE.md #11).
app.use('/api/mesh', meshKeyRouter);

// Sprint 35 F1 — Aptitude cert biometric router. POST /generate +
// /sign-challenge + /sign. Doctor/admin/gerente role gate. Generates
// the artifact ONLY — empresa cliente prints + signs in person + sends.
app.use('/api/medical', medicalAptitudeRouter);

// Sprint K §23-24 — Visitor control + express induction QR. check-in /
// check-out / acknowledge-induction / list-active. uid SIEMPRE from
// verified token; tenantId resolved from projects/{projectId}.tenantId.
app.use('/api/visitors', visitorsRouter);

// Sprint 23 Bucket FF — Ley 19.628 compliance surface (consent + RAT +
// data-subject access/rectification/erasure/portability). All write paths
// go through verifyAuth; the RAT catalog is intentionally public.
app.use('/api/compliance', complianceRouter);

// Sprint 31 Bucket PP — DS 67 + DS 76 PDF reglamento generators. Same
// /api/compliance surface; the routes are namespaced under /ds67 and /ds76.
app.use('/api/compliance', ds67ds76Router);

// Private regulatory signing surface. This router is mounted exactly once
// under /api and is never mirrored under /api/public/suseso.
app.use('/api', complianceKmsSigningRouter);

// Épica B1 — DS 67 siniestralidad simulator (read-only compute). Routes are
// namespaced under /:projectId/ds67/simulator/* — no clash with the /ds67
// PDF generators above.
app.use('/api/compliance', ds67SimulatorRouter);

// Sprint 38 — ADR-0017 generic emission endpoint:
//   POST /api/compliance/emit/:type with body { country, payload }
// Adapters are resolved via `services/compliance/registry.ts` and never
// auto-push to organisms. Mounted 2026-05-16 (Sprint E backend debt).
app.use('/api/compliance/emit', complianceEmitRouter);

// Sprint 24 Bucket KK — POST /api/onboarding/complete. Self-service
// tenant onboarding (industry, countries, tier, invites, first project).
app.use('/api', onboardingRouter);

// Sprint 39 PASO 2 — Wire UI bridge: persistence-backed read/write endpoints.
// `sitebook` exposes the Libro de Obra (atomic folio + idempotent writes).
// `insights` aggregates the inputs for risk-ranking, safety-talks and
// role-view widgets (read-only — engines are pure, server only stages data).
app.use('/api/sitebook', sitebookRouter);
app.use('/api/insights', insightsRouter);
// Sprint K reformulation 2026-05-17 — migrated feature routers BEFORE the
// monolith so they take precedence. Once all features migrate, the monolith
// (sprintK.ts) is deleted.
app.use('/api/sprint-k', incidentTrendsRouter);
app.use('/api/sprint-k', dataConfidenceRouter);
// B16 — offline sync-status tracker.
app.use('/api/sprint-k', syncStatusRouter);
// B16 — durable conflict_queue persistence (/:projectId/conflict-queue/*).
app.use('/api/sprint-k', conflictQueueRouter);
app.use('/api/sprint-k', portableHistoryRouter);
app.use('/api/sprint-k', confidentialReportsRouter);

// P0 fabrication guard (ticket 39baa66d-73fe-8113-92d3-f77c21e69724):
// official incident report is reconstructed server-side, never built
// from client content, and SHA-256 signed.
app.use('/api/sprint-k', incidentReportRouter);
app.use('/api/sprint-k', apprenticeshipRouter);
app.use('/api/sprint-k', lessonsLearnedRouter);
app.use('/api/sprint-k', riskRadarRouter);
app.use('/api/sprint-k', positiveObservationsRouter);
app.use('/api/sprint-k', residualRiskRouter);
app.use('/api/sprint-k', structuralLoadsRouter);
app.use('/api/sprint-k', maturityRouter);
// Risk block (B2) — paths /:projectId/risk-ranking/* and
// /:projectId/shift-risk-panel/* (compute-only; verifyAuth + assertProjectMember).
app.use('/api/sprint-k', riskRankingRouter);
app.use('/api/sprint-k', shiftRiskPanelRouter);
app.use('/api/sprint-k', drillsManagerRouter);
app.use('/api/sprint-k', workerReadinessRouter);
app.use('/api/sprint-k', workPermitsRouter);
app.use('/api/sprint-k', preShiftRiskRouter);
app.use('/api/sprint-k', cphsMinuteRouter);
app.use('/api/sprint-k', offlineInspectionsRouter);
app.use('/api/sprint-k', qrSignatureRouter);
app.use('/api/sprint-k', emergencyBrigadeRouter);
app.use('/api/sprint-k', engineeringControlsRouter);
app.use('/api/sprint-k', culturePulseRouter);
app.use('/api/sprint-k', knowledgeBaseRouter);
app.use('/api/sprint-k', pdcaRouter);
app.use('/api/sprint-k', suppliersRouter);
app.use('/api/sprint-k', annualReviewRouter);
// Sprint 39 — built + tested but never wired (missed app.use); mounted here.
app.use('/api/sprint-k', operationalChangeRouter); // MOC adapter-backed (/:projectId/moc/*)
app.use('/api/sprint-k', shiftHandoverRouter);     // shift handover (/:projectId/shift-handover/*)
app.use('/api/sprint-k', leadershipRouter);
app.use('/api/sprint-k', projectClosureRouter);
app.use('/api/sprint-k', drivingSafetyRouter);
app.use('/api/sprint-k', vulnerabilityRouter);
app.use('/api/sprint-k', sifRouter);
app.use('/api/sprint-k', wasteRouter);
app.use('/api/sprint-k', correctiveActionsRouter);
app.use('/api/sprint-k', lotoRouter);
// B4/H8 — Evidence chain-of-custody (register/replace/access/export); engine
// + adapter were inert dead-code until this mount (DEEP-EX-16 H8).
app.use('/api/sprint-k', custodyChainRouter);
app.use('/api/sprint-k', equipmentRouter);
// B10 — EPP flow, equipment QR, hazmat inventory (all /:projectId/<seg>/*).
app.use('/api/sprint-k', eppFlowRouter);
app.use('/api/sprint-k', equipmentQrRouter);
app.use('/api/sprint-k', hazmatInventoryRouter);
app.use('/api/sprint-k', dataQualityRouter);
app.use('/api/sprint-k', incidentBundleRouter);
// B4 — incident lifecycle + work-stoppage transitions.
app.use('/api/sprint-k', incidentFlowRouter);
app.use('/api/sprint-k', stoppageRouter);
app.use('/api/sprint-k', inboxRouter);
app.use('/api/sprint-k', photoEvidenceRouter);
app.use('/api', workersRouter);
app.use('/api/sprint-k', explainabilityRouter);
app.use('/api/sprint-k', aggregateTelemetryRouter);
app.use('/api/sprint-k', signaleticsRouter);
app.use('/api/sprint-k', controlComparatorRouter);
app.use('/api/sprint-k', vendorOnboardingRouter);
app.use('/api/sprint-k', aiToggleRouter);
app.use('/api/sprint-k', microtrainingRouter);
app.use('/api/sprint-k', consultativeSaleRouter);
app.use('/api/sprint-k', routeScoringRouter);
app.use('/api/sprint-k', jsaRouter);
app.use('/api/sprint-k', bowtieRouter);
app.use('/api/sprint-k', checklistBuilderRouter);
app.use('/api/sprint-k', multiRoleSummaryRouter);
app.use('/api/sprint-k', privacyRetentionRouter);
app.use('/api/sprint-k', commsDrillRouter);
app.use('/api/sprint-k', efficacyVerificationRouter);
app.use('/api/sprint-k', multiProjectRouter);
app.use('/api/sprint-k', rootCauseInvestigationRouter);
app.use('/api/sprint-k', skillGapRouter);
app.use('/api/sprint-k', pricingSimulatorRouter);
app.use('/api/sprint-k', documentVersioningRouter);
app.use('/api/sprint-k', formBuilderAdvancedRouter);
app.use('/api/sprint-k', contingencySimulationRouter);
app.use('/api/sprint-k', retaliationProtectionRouter);
app.use('/api/sprint-k', portfolioLessonsRouter);
app.use('/api/sprint-k', reputationalAlertsRouter);
app.use('/api/sprint-k', postTrainingRouter);
app.use('/api/sprint-k', aiQualityRouter);
app.use('/api/sprint-k', geofencePermissionsRouter);
app.use('/api/sprint-k', privacyShieldRouter);
app.use('/api/sprint-k', upsellRouter);
app.use('/api/sprint-k', deduplicationRouter);
app.use('/api/sprint-k', returnToWorkRouter);
app.use('/api/sprint-k', roiScenarioRouter);
app.use('/api/sprint-k', adminBurdenRouter);
app.use('/api/sprint-k', eventReplayRouter);
app.use('/api/sprint-k', auditChainRouter);
app.use('/api/sprint-k', horometroRouter);
app.use('/api', externalAuditPortalRouter);
app.use('/api/sprint-k', expressBundleRouter);
app.use('/api/sprint-k', researchModeRouter);
app.use('/api/sprint-k', orgMetricsRouter);
// B18 — analytics: reports automation, safety metrics, project comparator,
// predictive alerts (all /:projectId/<seg>/*).
app.use('/api/sprint-k', reportsAutomationRouter);
app.use('/api/sprint-k', safetyMetricsRouter);
app.use('/api/sprint-k', slaWatchRouter);
app.use('/api/sprint-k', projectComparatorRouter);
// Épica Rubros SII slice 4 — GET /api/sii/:projectId/rubro-benchmarks
// (anonymous cross-tenant rubro benchmarks; k-anonymity enforced server-side).
app.use('/api/sii', rubroBenchmarksRouter);
app.use('/api/sprint-k', predictiveAlertsRouter);
app.use('/api/sprint-k', spacedRepetitionRouter);
app.use('/api/sprint-k', continuityRouter);
app.use('/api/sprint-k', circadianRouter);
app.use('/api/sprint-k', safetyPerformanceRouter);
app.use('/api/sprint-k', commsRouter);
app.use('/api/sprint-k', fiveSRouter);
app.use('/api/sprint-k', hygieneRouter);
app.use('/api/sprint-k', mentalLoadRouter);
app.use('/api/sprint-k', regulatoryFrameworkRouter);
// B5 — legal obligations calendar (upcoming/overdue/acknowledge/snooze/history).
app.use('/api/sprint-k', legalObligationsRouter);
// Legal-unlock by dotación — headcount-triggered obligation reconciliation.
app.use('/api/legal', legalReconcileRouter);
app.use('/api/sprint-k', medicalCatalogsRouter);
app.use('/api/sprint-k', pinSignRouter);
app.use('/api/sprint-k', coachRagRouter);
app.use('/api/sprint-k', qrAckRouter);
app.use('/api/sprint-k', aiGuardrailsRouter);
app.use('/api/sprint-k', raciMatrixRouter);
app.use('/api/sprint-k', bbsRouter);
app.use('/api/sprint-k', safetyPostsRouter);
app.use('/api/sprint-k', criticalRolesRouter);
app.use('/api/sprint-k', nonConformityRouter);
app.use('/api/sprint-k', changeMgmtRouter);
app.use('/api/sprint-k', adoptionRouter);
// B17 — PyME onboarding maturity + plan wizard.
app.use('/api/sprint-k', pymeOnboardingRouter);
app.use('/api/sprint-k', pymeWizardRouter);
app.use('/api/sprint-k', agendaRouter);
app.use('/api/sprint-k', consistencyRouter);
app.use('/api/sprint-k', costCalculatorRouter);
// B15 — prevention cost scenarios.
app.use('/api/sprint-k', preventionCostRouter);
app.use('/api/sprint-k', expirationsRouter);
app.use('/api/sprint-k', fatigueRouter);
app.use('/api/sprint-k', escalationRouter);
app.use('/api/sprint-k', firstResponderMapRouter);
app.use('/api/sprint-k', contractorsRouter);
app.use('/api/sprint-k', evacuationRouter);
// B1 — headcount CRUD at /api/evacuation (paths /start, /scan-qr, /status, /end).
app.use('/api/evacuation', evacuationHeadcountRouter);
app.use('/api/sprint-k', exceptionsRouter);
app.use('/api/sprint-k', criticalControlsRouter);
app.use('/api/sprint-k', auditPortalRouter);
app.use('/api/sprint-k', drivingRouter);
app.use('/api/sprint-k', ergonomicsRouter);
app.use('/api/sprint-k', climateAwareSchedulingRouter);
app.use('/api/sprint-k', meetingPackRouter);
app.use('/api/sprint-k', routingRouter);
app.use('/api/sprint-k', protocolsRouter);
app.use('/api/sprint-k', cealSmRouter);
app.use('/api/sprint-k', workerHistoryRouter);
app.use('/api/sprint-k', pricingCalculatorRouter);
app.use('/api/sprint-k', rootCauseRouter);
app.use('/api/sprint-k', readReceiptsRouter);
// Sprint 39 Bloque 3.13 — useIndustryRules.ts already calls /api/sprint-k/:projectId/industry/*
// but the router was never mounted (client got 404s). Wired here.
app.use('/api/sprint-k', industryRulesRouter);
app.use('/api/sprint-k', softBlockingRouter);
app.use('/api/sprint-k', roleViewsRouter);
app.use('/api/sprint-k', safetyTalksRouter);
// Emergency block (B1) — lone-worker + refuges live under /api/sprint-k
// (router paths: /:projectId/lone-worker/* and /:projectId/refuges/*);
// restricted zones mount at /api/zones (paths: /define, /by-site/:projectId,
// /check, /entry-event, /entry-permissions/*). Previously orphaned → 404.
app.use('/api/sprint-k', loneWorkerRouter);
app.use('/api/sprint-k', refugesRouter);
app.use('/api/zones', restrictedZonesRouter);

// Sprint K §106-108 — Excel importer mount. Two endpoints under /api/import:
//   • POST /api/import/excel  → parse + validate + dedupe (no writes)
//   • POST /api/import/commit → persist a validated batch
// El body parser local del router permite 5MB (override del 64kb global).
app.use('/api', importRouter);

// Sprint 21 Ola 4 Bucket M.5 — IANA-registered MIME for `.usdz` so iOS
// Safari invokes AR Quick Look. Without this header the browser treats
// the file as a generic download. Applies to BOTH dev (vite middleware)
// and prod (express.static) — declared upstream so both paths inherit it.
app.get(/^\/models\/ar\/.*\.usdz$/, (_req, res, next) => {
  res.type('model/vnd.usdz+zip');
  next();
});

// Sprint 21 Ola 5 Bucket O (Brecha B) — cross-origin isolation headers
// for the SLM offline weights served under `/models/slm/*`.
//
// ONNX Runtime Web's WASM threading + SharedArrayBuffer code paths
// require the page to be cross-origin isolated. We scope COEP=require-corp
// to `/models/slm/*` rather than the whole app because globally enabling
// it would break our embedded Google Maps / Stripe / OAuth callbacks
// (they don't ship CORP headers).
//
// The `immutable` cache directive is safe because the weights are
// versioned by URL (cache-busted via `cacheVersion` in OnnxSlmAdapter).
app.use('/models/slm', (_req, res, next) => {
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  next();
});

// Vite middleware for development. In production, dist/ is served as static
// + an SPA fallback gets registered at the END of the middleware chain
// (search for "SPA catch-all fallback" below) so it doesn't shadow API mounts
// declared after this block (#506 contract test serverMountOrder caught this).
let INDEX_HTML_TEMPLATE: string | null = null;
if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
  const vite = await createViteServer({
    server: { middlewareMode: true },
    appType: "spa",
  });
  // Vite's dev middleware includes an SPA fallback that serves index.html for
  // unmatched GETs (and 404s unmatched POSTs). Mounted before the /api + /billing
  // routers declared later in this file, it SHADOWS every API mount that follows
  // (GET /api/billing/* → index.html, POST → 404) — a dev/E2E-only bug, since prod
  // (NODE_ENV=production) defers its SPA fallback to the very end (see the "SPA
  // catch-all fallback"). Skip Vite for the server's own route namespaces so those
  // requests fall through to the real routers below; everything else (SPA routes,
  // /src modules, @vite client, HMR) still reaches Vite.
  app.use((req, res, next) => {
    if (req.path === '/api' || req.path.startsWith('/api/') || req.path === '/billing' || req.path.startsWith('/billing/')) {
      return next();
    }
    return vite.middlewares(req, res, next);
  });
} else {
  // Sprint 20 13th wave Bucket C — production index.html is read once at
  // boot and cached; per-request work is just swapping the __CSP_NONCE__
  // placeholder for the nonce that securityHeaders middleware put in
  // res.locals.cspNonce. Re-reading the file every request would be a
  // perf cliff for a high-traffic root route. If the file is missing
  // (broken build), fall through to a 503 rather than serving the
  // template literal placeholder to a real browser.
  const distPath = path.join(process.cwd(), 'dist');
  // Vite emits hashed assets under /assets/ (content hash in filename).
  // These are immutable — safe to cache for 1 year. PSI flags missing
  // Cache-Control on these responses; the immutable directive tells the
  // browser it can skip revalidation entirely.
  app.use('/assets', (_req, res, next) => {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    next();
  });
  app.use(express.static(distPath, { index: false }));

  try {
    INDEX_HTML_TEMPLATE = fs.readFileSync(
      path.join(distPath, 'index.html'),
      'utf8',
    );
  } catch (err) {
    console.warn('[boot] dist/index.html not readable; SPA fallback will 503:', err);
  }
}

// Billing routes — extracted to src/server/routes/billing.ts in Round 17 R2
// Phase 2 split. Two mounts because /billing/webpay/return MUST live at the
// root (Transbank commerce config has the exact path) while the rest of the
// billing surface stays under /api/billing/.
app.use("/api/billing", billingApiRouter);
// Round 22 — audit fix CRITICAL #1: subscription upgrade with payment verify
app.use("/api/subscription", subscriptionRouter);
// Audit 2026-Q4 — pilot grant / list / revoke endpoints. Same admin gate
// (isAdminRole) as the rest of /api/admin. Mounted at /api/admin so the
// existing verifyAuth + role middleware applies.
app.use("/api/admin", adminPilotsRouter);
// Cascarón soft-delete (block 3a): POST /api/account/anonymize — 2FA-gated
// irreversible PII anonymization (Ley 21.719 / GDPR / Apple).
app.use("/api/account", accountRouter);
// ADR-0011 triple-gate digital-twin router — mounts the previously
// orphaned verifyTwinStepUp middleware behind verifyAuth +
// assertProjectMember (paths: /api/digitalTwin/access|polygons/:projectId).
app.use("/api/digitalTwin", digitalTwinRouter);
app.use("/billing", billingWebpayRouter);
// Sprint 23 Bucket GG — DTE / SII admin endpoints. Mount AFTER /api/billing
// because the auto-issue path is invoked from billing handlers; mounting the
// admin surface here keeps the route surface co-located with billing.
app.use("/api/dte", dteRouter);

// Initialize RAG system asynchronously
initializeRAG().catch(console.error);

// Start background environmental polling (every 10 minutes).
// Sprint 27 (audit P0 H10) — capture the timer handle so SIGTERM can
// clear it; otherwise Cloud Run's 10-second drain budget can't exit
// cleanly on revision rollover.
//
// Sprint 35 audit P1 §1.3 — gate the tick with a Firestore-backed
// distributed lease so only ONE Cloud Run replica fetches the global
// environmental context per interval. TTL = 9 minutes (slightly less
// than the 10-minute period) so a crashed replica's lease expires
// before the next tick and the cluster doesn't stall.
const RUNTIME_INSTANCE_ID =
  process.env.K_REVISION ||
  process.env.HOSTNAME ||
  `pid-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
const ENV_POLL_INTERVAL_MS = 10 * 60 * 1000;
const ENV_POLL_LEASE_TTL_MS = 9 * 60 * 1000;

async function envPollingTick(): Promise<void> {
  try {
    const lease = await acquireLease(
      'envPolling',
      ENV_POLL_LEASE_TTL_MS,
      RUNTIME_INSTANCE_ID,
    );
    if (!lease.acquired) return; // another replica owns this tick
    await updateGlobalEnvironmentalContext();
  } catch (err) {
    // NEVER crash the timer — log + Sentry capture and let the next
    // interval re-attempt. The audit explicitly requires this safety.
    console.error('[envPolling] tick failed:', err);
    try {
      getErrorTracker().captureException(
        err instanceof Error ? err : new Error(String(err)),
        { trigger: 'envPolling', tags: { phase: 'tick' } } as any,
      );
    } catch {
      /* swallow */
    }
  }
}

const environmentalPollingHandle = setInterval(
  () => {
    void envPollingTick();
  },
  ENV_POLL_INTERVAL_MS,
);

// Run immediately at startup (also lease-gated so only one replica wins).
void envPollingTick();

// Round 21 R21 B1 Phase 5 split — `setupBackgroundTriggers` (FCM + RAG
// onSnapshot listeners) extracted to src/server/triggers/backgroundTriggers.ts.
// `setupHealthCheckInterval` (the 6h project safety pass) extracted to
// src/server/triggers/healthCheck.ts. Both expose stop/unsubscribe handles
// for graceful shutdown — wired into SIGTERM below.

// ─────────────────────────────────────────────────────────────────────
// Round 18 Phase 3 split — Curriculum claims + WebAuthn challenge.
//
// 5 curriculum endpoints (POST /claim, GET /claims, POST /claim/:id/resend,
// GET /referee/:token, POST /referee/:token) plus the WebAuthn challenge
// issuance endpoint extracted to src/server/routes/curriculum.ts. The
// helpers (`buildCurriculumAuditor`, `buildClaimEmailHtml`, `buildWebAuthnDb`)
// moved with them — they had no other callers in server.ts. Mounted
// via TWO routers because the WebAuthn endpoint lives at /api/auth/...
// not /api/curriculum/...
// ─────────────────────────────────────────────────────────────────────
app.use('/api/curriculum', curriculumRouter);
app.use('/api/auth', webauthnChallengeRouter);

// Plan 2026-05-24 §D.X — SiteBook firma electrónica avanzada DS 76 via
// WebAuthn ECDSA-P256. Endpoints: /options + /verify. La verificación
// criptográfica reutiliza verifyWebAuthnAssertion (mismo path que el
// step-up de Twin), con la diferencia de que el challenge se DERIVA del
// hash del documento (no es random), bindando matemáticamente la firma
// al contenido exacto de la entry persistida.
const { sitebookSignRouter } = await import('./src/server/routes/sitebookSignRoutes.js');
app.use('/api/sitebook', sitebookSignRouter);

// TestSprite TC075 — terminal JSON 404 for the /api namespace.
// Mounted AFTER every /api router (so a known route keeps its own response)
// and BEFORE the production SPA catch-all (so the SPA shell never answers an
// API path with HTML). Unknown /api paths and wrong methods now answer
// `404 {"error":"not_found"}` with Content-Type application/json.
app.use('/api', apiNotFoundJson);

// Prototype Fusion Phase 6.1 — FCM notify-brigada endpoint
// Sends emergency FCM push to all supervisors/gerentes/prevencionistas in a project
//
// Sprint 32 audit P0 — `/api/emergency/notify-brigada` migrated to
// src/server/routes/emergency.ts so it reuses `sendToProjectSupervisors`
// (cross-collection lookup `users/{uid}.fcmTokens` + cache). The previous
// inline implementation regressed H7 (Sprint 27 fix) by reading only the
// legacy `members/{uid}.fcmToken` singular field, producing `notified: 0`
// for installations that registered tokens via /api/push/register-token.
// The route is now exposed via `app.use('/api/emergency', emergencyRouter)`
// at the top of this file.

// Round 13: Express terminal error middleware. MUST be the last `app.use(...)`
// — Express only treats 4-arg middleware as an error handler, and only
// the first one registered after the failing route runs. Any unhandled
// exception thrown synchronously inside a route, or an `await`-rejected
// promise that bubbles out of an async handler with `next(err)` (or with
// Express 5's automatic forwarding), lands here.
//
// Safety contract:
//   • Wrapped in try/catch — observability MUST NOT break the response.
//   • Sends 500 ONLY if headers haven't been sent (protects against
//     double-send when the route already started streaming).
//   • Does NOT call `next(err)` — this is the terminal handler. Calling
//     next would defer to Express's default handler which writes an HTML
//     error page; the JSON shape we emit here is what callers expect.
// SPA catch-all fallback — MUST be the last `app.get` before the error
// handler so it doesn't shadow any /api/* mount above. Production-only
// (Vite middlewareMode handles the SPA in dev). #506 contract test
// `serverMountOrder` enforces this ordering.
if (process.env.NODE_ENV === "production") {
  app.get('/{*splat}', (_req, res) => {
    if (!INDEX_HTML_TEMPLATE) {
      return res.status(503).type('text/plain').send('SPA bundle missing');
    }
    const nonce = (res.locals.cspNonce as string | undefined) ?? '';
    // Global replace: even though there's only one __CSP_NONCE__ hit
    // today, future template additions can include the placeholder
    // anywhere and still get substituted in a single pass.
    const html = stampCspNonce(INDEX_HTML_TEMPLATE, nonce);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(html);
  });
}

/**
 * [P0] Redact secrets from request URLs before they reach logs/observability.
 * The health-vault share URL carried its secret in the PATH
 * (`/vault/share/{tokenId}/{secret}`) — any unhandled error on that route
 * logged the full secret via req.url (browser history, proxy logs, Sentry,
 * exception logs). The share now uses a URL fragment (never sent to the
 * server), but legacy URLs / other token-in-path routes must not leak either.
 * Applied to every req.url that reaches the error tracker or logger.
 */
app.use((err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  try {
    getErrorTracker().captureException(
      err instanceof Error ? err : new Error(String(err)),
      {
        endpoint: redactSensitiveUrl(req.url),
        tags: { method: req.method },
      },
    );
  } catch (trackerError) {
    // Observability layer faulted — log via console (NOT logger, to
    // avoid recursion through observability) and keep going.

    console.warn('[observability] error tracker captureException failed:', trackerError);
  }
  try {
    logger.error('express_unhandled_error', err instanceof Error ? err : new Error(String(err)), {
      method: req.method,
      url: redactSensitiveUrl(req.url),
    });
  } catch {
    /* logger faulted — last-ditch fallback below still fires */
  }
  if (!res.headersSent) {
    res.status(500).json({ error: 'internal_server_error' });
  }
});

let triggersHandle: { unsubscribe: () => void } | null = null;
let materializerHandle: MaterializerListenerHandle | null = null;
let healthHandle: { stop: () => void } | null = null;
let systemEngineHandle: { unsubscribe: () => void } | null = null;
let roleClaimsSyncHandle: { unsubscribe: () => void } | null = null;
let assignedSitesSyncHandle: { unsubscribe: () => void } | null = null;
let mqttBridgeHandle: MqttBridgeHandle | null = null;

// AUDIT-2026-06 B19 — capture the handle so SIGTERM can drain in-flight
// requests via server.close() instead of killing them with process.exit.
const httpServer = app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on http://localhost:${PORT}`);

  if (admin.apps.length > 0) {
    triggersHandle = setupBackgroundTriggers({
      db: admin.firestore(),
      messaging: admin.messaging(),
      resend,
      fieldValue: FieldValue,
    });

    // Canonical Zettelkasten projection. The default is ON so every server
    // instance converges tenant-scoped and legacy source docs into `nodes`.
    // Set MATERIALIZER_ENABLED=false for an explicit emergency rollback.
    if (process.env.MATERIALIZER_ENABLED !== 'false') {
      const materializerDb = admin.firestore();
      materializerHandle = setupMaterializerListener({
        db: materializerDb,
        resolveProjectTenant: async (projectId) => {
          const project = await materializerDb.collection('projects').doc(projectId).get();
          const data = project.exists ? project.data() as { tenantId?: unknown } | undefined : undefined;
          return typeof data?.tenantId === 'string' && data.tenantId.length > 0
            ? data.tenantId
            : null;
        },
      });
    } else {
      logger.info('zettelkasten_materializer_disabled', {
        reason: 'MATERIALIZER_ENABLED=false',
      });
    }

    // SystemEngine — server-side trigger. Listens via collectionGroup so a
    // single subscription covers every project's system_events subcollection
    // (projects/{pid}/system_events since the A4 re-scope).
    // Cleanup is wired into SIGTERM (no leaked listener on rolling deploy).
    systemEngineHandle = setupSystemEngineTrigger({
      db: admin.firestore(),
      // AUDIT-2026-06 B19 — the Phase 1 hook the module header always
      // promised: one idempotent audit_logs row per system event. Without
      // it the listener validated + deduped and then did NOTHING.
      onEvent: makeSystemEventAuditor(admin.firestore(), () =>
        FieldValue.serverTimestamp(),
      ),
    });

    // M-1 / F7 enabler — mirror users/{uid}.role into the `role` custom
    // claim (Storage rules cannot read Firestore; the claim is their only
    // role signal, and no normal flow minted it). Idempotent, self-healing
    // on every boot (initial snapshot = natural backfill), zero Auth I/O in
    // steady state via the claimsSync mirror stamp; lifecycle-locked claims
    // (inactive/anonymized) are never overwritten. See roleClaimsSync.ts.
    roleClaimsSyncHandle = setupRoleClaimsSync({
      db: admin.firestore(),
      auth: admin.auth(),
      fieldValue: FieldValue,
    });

    // M-1 Fase 4 (cierre total de storage) — mirror projects/{pid}.members
    // (+ createdBy) into each member's `assignedSiteIds` custom claim. Storage
    // rules cannot read Firestore; this claim is memberOfSite()'s only signal
    // and NO flow minted it (buildClaimsWithAssignedSites was orphaned), so the
    // old escape hatch left EVERY project's files cross-tenant readable. Now
    // storage.rules is fail-closed and this trigger makes the claim REAL.
    // Idempotent, boot snapshot = natural backfill. See assignedSitesSync.ts.
    assignedSitesSyncHandle = setupAssignedSitesSync({
      db: admin.firestore(),
      auth: admin.auth(),
      fieldValue: FieldValue,
    });

    // Proactive Project Health Checks (Every 6 hours to balance quota).
    // Sprint 35 audit P1 §1.3 — gate with distributed lease so only one
    // Cloud Run replica runs the 6h safety pass. TTL = 5h 30m: shorter
    // than the interval so a crashed replica's lease expires before the
    // next tick.
    healthHandle = setupHealthCheckInterval({
      db: admin.firestore(),
      gate: async () => {
        const lease = await acquireLease(
          'projectHealthCheck',
          5 * 60 * 60 * 1000 + 30 * 60 * 1000,
          RUNTIME_INSTANCE_ID,
        );
        return lease.acquired;
      },
    });

    // claude/mqtt-wire (2026-06) — MQTT → telemetry_events bridge boot.
    //
    // Long-lived broker subscription (same lifecycle family as the
    // Firestore triggers above). Industrial gas/atmosphere sensors publish
    // to `[prefix/]tenants/{t}/projects/{p}/devices/{d}/telemetry`; only
    // devices enrolled via POST /api/iot/devices/register are accepted and
    // accepted samples land in the SAME top-level `telemetry_events` the
    // HMAC ingest writes — the confined-space gas gate consumes both rails
    // transparently. Absent MQTT_BROKER_URL ⇒ cleanly OFF (logged once
    // inside the module); boot failures degrade the feature, never HTTP.
    startMqttTelemetryBridge({
      env: process.env,
      db: admin.firestore(),
      messaging: admin.messaging(),
    })
      .then((handle) => {
        mqttBridgeHandle = handle;
      })
      .catch((err) => {
        // startMqttTelemetryBridge never rejects by contract; belt-and-braces.
        console.warn('[iot] MQTT bridge boot failed (continuing without it):', err);
      });
  }
});

// Graceful shutdown — release the onSnapshot listeners and the 6h
// interval so the process can exit cleanly on SIGTERM (Cloud Run sends
// SIGTERM ~10s before SIGKILL on revision rollover).
process.on('SIGTERM', () => {
  // AUDIT-2026-06 B19 — drain in-flight HTTP via server.close() before
  // exiting (the old handler process.exit(0)'d immediately, killing
  // responses mid-flight on every Cloud Run revision rollover). The 8s
  // drain budget sits inside Cloud Run's ~10s SIGTERM→SIGKILL window.
  gracefulShutdown({
    server: httpServer,
    cleanups: [
      () => materializerHandle?.unsubscribe(),
      () => triggersHandle?.unsubscribe(),
      () => healthHandle?.stop(),
      () => systemEngineHandle?.unsubscribe(),
      () => roleClaimsSyncHandle?.unsubscribe(),
      () => assignedSitesSyncHandle?.unsubscribe(),
      // Sprint 27 (audit P0 H10) — clear the env polling interval too.
      () => clearInterval(environmentalPollingHandle),
      // claude/mqtt-wire — release the MQTT bridge subscription + client.
      () => {
        if (mqttBridgeHandle) {
          mqttBridgeHandle.stop().catch(() => {
            /* shutdown — swallow */
          });
        }
      },
    ],
  });
});

// Praeventio Guard — Sprint 23 Bucket FF.
//
// HTTP surface for Ley 19.628 compliance:
//
//   POST   /api/compliance/consent
//   DELETE /api/compliance/consent/:purpose
//   GET    /api/compliance/consent
//   POST   /api/compliance/data-request
//   GET    /api/compliance/data-request/:id
//   GET    /api/compliance/processing-activities
//   GET    /api/compliance/subprocessors              (public, GDPR art.28)
//   GET    /api/compliance/data-export/:requestId
//   GET    /api/compliance/data-export/:requestId/bundle  (DSAR machine-readable)
//   POST   /api/compliance/admin/data-request/:id/process   (admin)
//   POST   /api/compliance/admin/data-request/:id/erase     (admin, destructive)
//
// All write endpoints require `verifyAuth`. The processing-activities
// catalog is intentionally public (no auth) — it is the published RAT and
// has no PII, so a SERNAC inspector or any data subject can inspect it
// without registering. The /api/ rate limiter in server.ts already gates
// all of these paths.
//
// The two /admin endpoints (Ley 21.719 roadmap gap G-8, P0) additionally
// re-read the caller's role from Firebase Auth custom claims — the same
// server-authoritative gate as src/server/routes/admin.ts — so a client
// token claiming `admin` cannot process or erase another subject's data.

import { Router } from 'express';
import { z } from 'zod';
import { verifyAuth } from '../middleware/verifyAuth.js';
// Sprint 28 Bucket B3 — Zod transversal middleware (audit hallazgo H17).
import { validate } from '../middleware/validate.js';
import { auditServerEvent } from '../middleware/auditLog.js';
import { logger } from '../../utils/logger.js';
import { captureRouteError } from '../middleware/captureRouteError.js';
import { assertTargetInCallerTenant } from '../auth/tenantAuthorization.js';
import {
  recordConsent,
  revokeConsent,
  getConsentStatus,
  requestDataAccess,
  getDataAccessRequest,
  listDataAccessRequests,
  processDataAccessRequest,
  type DataAccessRequest,
  exportUserData,
  eraseUserData,
  getProcessingActivities,
  REQUESTS_COLLECTION,
  ComplianceError,
  type ConsentPurpose,
  type LegalBasis,
  type MinimalComplianceDb,
} from '../../services/compliance/ley19628.js';
// Sprint P1 privacidad — GDPR art.28 sub-procesador list (público).
import { SUBPROCESSORS } from '../../services/compliance/subprocessors.js';
// Sprint P1 privacidad — DSAR machine-readable bundle (GDPR art.20 + Ley 21.719 art.16).
import { buildCombinedBundle } from '../../services/compliance/bundleExport.js';
// Admin gate for the ARCO processing endpoints — role re-read from Firebase
// Auth custom claims (mirrors firestore.rules' isAdmin() and admin.ts).
import { isAdminRole } from '../../types/roles.js';
// [P0][privacidad] Unified erasure: the ARCO /erase endpoint must not leave a
// live Firebase account. `eraseUserData` sweeps top-level docs; `anonymizeUser`
// disables Auth + revokes sessions + scrubs PII + writes the immutable proof.
// Both run under one orchestration so 'Mis datos' and 'Configuración' converge.
import { anonymizeUser } from '../services/anonymizeUser.js';
// Sprint 31 Bucket MM — multi-regime privacy compliance.
import {
  getActiveRegimes,
  getMostStrictRegime,
  strictestDeadlineDays,
} from '../../services/privacy/registry.js';
// F.2 compliance traffic light — REAL engine + coverage-aware honesty wrapper.
import {
  computeTrafficLight,
  type ComplianceCategory,
} from '../../services/compliance/trafficLightEngine.js';
import { applyCoverage } from '../../services/compliance/trafficLightCoverage.js';
import { resolveComplianceSector } from '../../services/compliance/sectorMapping.js';

import { getFirestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import {
  assertProjectMember,
  ProjectMembershipError,
} from '../../services/auth/projectMembership.js';
import { scalarRouteParams } from "../http/scalarRouteParams.js";
import type {
  ComplianceWorkflowZkNodeType,
  RiskNodePayload,
  RiskNodeSeverity,
} from '../../services/zettelkasten/types.js';

export const COMPLIANCE_WORKFLOW_ZK_NODE_META: Readonly<
  Record<
    ComplianceWorkflowZkNodeType,
    { title: string; reference: string; defaultSeverity: RiskNodeSeverity }
  >
> = {
  'acta-cphs': { title: 'Acta de Comité Paritario (DS 44/2024)', reference: 'DS 44/2024', defaultSeverity: 'info' },
  'plan-evacuacion': { title: 'Plan de evacuación de faena', reference: 'DS-594', defaultSeverity: 'info' },
  'plan-emergencia': { title: 'Plan de emergencia de faena', reference: 'DS-594', defaultSeverity: 'info' },
  'plan-prevencion': { title: 'Plan de prevención de riesgos (DS 44/2024)', reference: 'DS 44/2024', defaultSeverity: 'info' },
  'simulacro-evacuacion': { title: 'Simulacro de evacuación registrado', reference: 'DS-594', defaultSeverity: 'info' },
  'simulacro-incendio': { title: 'Simulacro de incendio registrado', reference: 'NFPA-14', defaultSeverity: 'info' },
  'simulacro-rescate-confinado': { title: 'Simulacro de rescate en espacio confinado', reference: 'OSHA-1910-146', defaultSeverity: 'info' },
  'simulacro-derrame-quimico': { title: 'Simulacro de derrame químico', reference: 'DS-43', defaultSeverity: 'info' },
  'simulacro-medevac': { title: 'Simulacro de evacuación médica (MEDEVAC)', reference: 'Ley-16744', defaultSeverity: 'info' },
  'matriz-aspectos-ambientales': { title: 'Matriz de aspectos e impactos ambientales', reference: 'ISO-14001', defaultSeverity: 'info' },
  'matriz-legal-aplicable': { title: 'Matriz de legislación aplicable', reference: 'ISO-45001', defaultSeverity: 'info' },
  'procedimiento-trabajo-seguro': { title: 'Procedimiento de trabajo seguro (PTS)', reference: 'ISO-45001', defaultSeverity: 'info' },
  'instructivo-tarea': { title: 'Instructivo de tarea específica', reference: 'ISO-45001', defaultSeverity: 'info' },
  'estandar-operacional': { title: 'Estándar operacional SST', reference: 'ISO-45001', defaultSeverity: 'info' },
  'check-list-cinco-pasos': { title: 'Checklist de 5 pasos pre-tarea', reference: 'internal', defaultSeverity: 'info' },
  'ats-analisis-trabajo-seguro': { title: 'Análisis de trabajo seguro (ATS)', reference: 'ISO-45001', defaultSeverity: 'info' },
  'certificacion-iso-45001': { title: 'Certificación ISO 45001 vigente', reference: 'ISO-45001', defaultSeverity: 'info' },
  'certificacion-ohsas-18001': { title: 'Certificación OHSAS 18001 (referencia histórica)', reference: 'OHSAS-18001', defaultSeverity: 'low' },
  'mutual-rate-cotizacion': { title: 'Tasa de cotización adicional Mutual (DS 110)', reference: 'DS-110', defaultSeverity: 'info' },
  'investigacion-causa-raiz': { title: 'Investigación de causa raíz (RCA)', reference: 'Ley-16744', defaultSeverity: 'medium' },
  'plan-accion-correctivo': { title: 'Plan de acción correctivo (CAPA)', reference: 'ISO-45001', defaultSeverity: 'medium' },
  'plan-accion-preventivo': { title: 'Plan de acción preventivo', reference: 'ISO-45001', defaultSeverity: 'low' },
  'verificacion-eficacia-accion': { title: 'Verificación de eficacia de acción', reference: 'ISO-45001', defaultSeverity: 'info' },
  'reglamento-interno': { title: 'Reglamento Interno RIOHS', reference: 'Ley-16744', defaultSeverity: 'info' },
  'mof-manual-organizacion-funciones': { title: 'Manual de organización y funciones (MOF)', reference: 'internal', defaultSeverity: 'info' },
  'organigrama-prevencion': { title: 'Organigrama del área de prevención (DS 44/2024)', reference: 'DS 44/2024', defaultSeverity: 'info' },
  'comite-paritario-acta': { title: 'Acta de sesión de Comité Paritario (DS 44/2024)', reference: 'DS 44/2024', defaultSeverity: 'info' },
  'comite-paritario-eleccion': { title: 'Elección de Comité Paritario (DS 44/2024)', reference: 'DS 44/2024', defaultSeverity: 'info' },
  'comite-paritario-capacitacion': { title: 'Capacitación a Comité Paritario (DS 44/2024)', reference: 'DS 44/2024', defaultSeverity: 'info' },
  'derecho-saber': { title: 'Obligación de informar / Derecho a saber (DS 44/2024)', reference: 'DS 44/2024', defaultSeverity: 'info' },
  'derecho-saber-recibido': { title: 'Constancia de recepción Derecho a saber (DS 44/2024)', reference: 'DS 44/2024', defaultSeverity: 'info' },
  'odi-obligacion-informar': { title: 'Registro ODI — Obligación de informar (DS 44/2024)', reference: 'DS 44/2024', defaultSeverity: 'info' },
  'kpi-tasa-frecuencia': { title: 'KPI tasa de frecuencia de accidentes', reference: 'Ley-16744', defaultSeverity: 'info' },
  'kpi-tasa-gravedad': { title: 'KPI tasa de gravedad de accidentes', reference: 'Ley-16744', defaultSeverity: 'info' },
  'kpi-tasa-accidentabilidad': { title: 'KPI tasa de accidentabilidad', reference: 'Ley-16744', defaultSeverity: 'info' },
  'kpi-cumplimiento-ipercs': { title: 'KPI cumplimiento de IPERCs', reference: 'ISO-45001', defaultSeverity: 'info' },
  'kpi-cumplimiento-charlas': { title: 'KPI cumplimiento de charlas diarias', reference: 'internal', defaultSeverity: 'info' },
  'kpi-cumplimiento-inspecciones': { title: 'KPI cumplimiento de inspecciones planificadas', reference: 'ISO-45001', defaultSeverity: 'info' },
  'reporte-mensual-cphs': { title: 'Reporte mensual del Comité Paritario (DS 44/2024)', reference: 'DS 44/2024', defaultSeverity: 'info' },
  'reporte-mensual-mutual': { title: 'Reporte mensual a Mutual', reference: 'Ley-16744', defaultSeverity: 'info' },
  'reporte-anual-superintendencia': { title: 'Reporte anual a Superintendencia (SUSESO)', reference: 'SUSESO', defaultSeverity: 'info' },
  'multa-recibida': { title: 'Multa recibida por fiscalización', reference: 'internal', defaultSeverity: 'high' },
  'fiscalizacion-dt': { title: 'Fiscalización de la Dirección del Trabajo', reference: 'Ley-16744', defaultSeverity: 'medium' },
  'fiscalizacion-seremi': { title: 'Fiscalización de la SEREMI de Salud', reference: 'DS-594', defaultSeverity: 'medium' },
  'fiscalizacion-sernageomin': { title: 'Fiscalización de SERNAGEOMIN', reference: 'DS-132', defaultSeverity: 'medium' },
  'observacion-seremi': { title: 'Observación emitida por la SEREMI', reference: 'DS-594', defaultSeverity: 'medium' },
  'cierre-faena': { title: 'Cierre formal de faena', reference: 'DS-76', defaultSeverity: 'info' },
  'apertura-faena': { title: 'Apertura formal de faena', reference: 'DS-76', defaultSeverity: 'info' },
  'aviso-faena-dt': { title: 'Aviso de faena a la Dirección del Trabajo', reference: 'DS-76', defaultSeverity: 'info' },
  'aviso-faena-seremi': { title: 'Aviso de faena a la SEREMI de Salud', reference: 'DS-594', defaultSeverity: 'info' },
  'contrato-trabajador': { title: 'Hito de contrato laboral registrado', reference: 'Codigo-Trabajo', defaultSeverity: 'info' },
  'finiquito-trabajador': { title: 'Hito de finiquito laboral registrado', reference: 'Codigo-Trabajo', defaultSeverity: 'info' },
  'historial-medico-pre-ocupacional': { title: 'Hito historial médico pre-ocupacional', reference: 'DS-594', defaultSeverity: 'info' },
  'historial-medico-ocupacional': { title: 'Hito historial médico ocupacional', reference: 'DS-594', defaultSeverity: 'info' },
  'historial-medico-egreso': { title: 'Hito historial médico de egreso', reference: 'DS-594', defaultSeverity: 'info' },
};

/**
 * Pure zero-PII ZK payload builder for workflow & compliance lifecycle events (PR F9-7).
 * Never embeds worker names, RUTs, UIDs, emails, salaries, or clinical diagnoses.
 */
export function buildComplianceWorkflowZkSignal(input: {
  projectId: string;
  kind: ComplianceWorkflowZkNodeType;
  severity?: RiskNodeSeverity;
  status?: string;
  period?: string;
  summary?: string;
}): RiskNodePayload | null {
  const projectId = input.projectId.trim();
  if (!projectId) return null;
  const meta = COMPLIANCE_WORKFLOW_ZK_NODE_META[input.kind];
  const description = input.summary?.trim() || `${meta.title} (${meta.reference}).`;
  return {
    title: meta.title,
    description,
    type: input.kind,
    severity: input.severity ?? meta.defaultSeverity,
    metadata: {
      source: 'compliance-workflow',
      status: input.status?.trim() || null,
      period: input.period?.trim() || null,
    },
    connections: [projectId],
    references: [meta.reference],
  };
}


const VALID_PURPOSES: ConsentPurpose[] = [
  'core_service',
  'geolocation',
  'analytics',
  'marketing',
  'research_anonymized',
];

const VALID_LEGAL_BASES: LegalBasis[] = [
  'consent',
  'contract',
  'legal_obligation',
  'vital_interest',
  'public_task',
  'legitimate_interest',
];

function getDb(): MinimalComplianceDb {
  // The `getFirestore()` shape is wider than `MinimalComplianceDb` but
  // structurally compatible at the call sites we use. The cast is the same
  // pattern as `assertProjectMember(uid, projectId, getFirestore())`.
  return getFirestore() as unknown as MinimalComplianceDb;
}

const router = Router();

// ---------------------------------------------------------------------------
// Public RAT (Article 30 GDPR equivalent) — no auth
// ---------------------------------------------------------------------------

router.get('/processing-activities', (_req, res) => {
  res.json({ activities: getProcessingActivities() });
});

// ---------------------------------------------------------------------------
// Public sub-procesador list (GDPR art.28 + LGPD + Ley 21.719)
// Sin auth: cualquier titular o SERNAC inspector puede consultar la lista.
// El rate-limit global de /api/ ya cubre DDoS; no agregamos auth para no
// levantar la barrera del titular (derecho fundamental).
// ---------------------------------------------------------------------------
router.get('/subprocessors', (_req, res) => {
  res.json({ subprocessors: SUBPROCESSORS });
});

// ---------------------------------------------------------------------------
// Consent
// ---------------------------------------------------------------------------

router.post('/consent', verifyAuth, async (req, res) => {
  const uid = req.user!.uid;
  const { purpose, granted, legalBasis, textVersion } = req.body ?? {};

  if (!VALID_PURPOSES.includes(purpose)) {
    return res.status(400).json({ error: 'invalid_purpose' });
  }
  if (typeof granted !== 'boolean') {
    return res.status(400).json({ error: 'invalid_granted' });
  }
  if (!VALID_LEGAL_BASES.includes(legalBasis)) {
    return res.status(400).json({ error: 'invalid_legal_basis' });
  }
  if (typeof textVersion !== 'string' || textVersion.length === 0 || textVersion.length > 64) {
    return res.status(400).json({ error: 'invalid_text_version' });
  }

  try {
    const record = await recordConsent(getDb(), {
      uid,
      purpose,
      granted,
      legalBasis,
      textVersion,
    });
    // CLAUDE.md #3: consent recording is a state-changing compliance write.
    await auditServerEvent(req, 'compliance.consent', 'compliance', {
      uid,
      purpose,
      granted,
      legalBasis,
      textVersion,
    });
    return res.json({ ok: true, record });
  } catch (err) {
    if (err instanceof ComplianceError) {
      return res.status(err.httpStatus).json({ error: err.code });
    }
    logger.error(
      'compliance_record_consent_failed',
      err instanceof Error ? err : new Error(String(err)),
      { uid },
    );
    captureRouteError(err, 'compliance.record_consent', { uid });
    return res.status(500).json({ error: 'internal_error' });
  }
});

router.delete('/consent/:purpose', verifyAuth, async (req, res) => {
  const uid = req.user!.uid;
  const purpose = scalarRouteParams(req.params).purpose as ConsentPurpose;
  if (!VALID_PURPOSES.includes(purpose)) {
    return res.status(400).json({ error: 'invalid_purpose' });
  }
  try {
    await revokeConsent(getDb(), uid, purpose);
    // CLAUDE.md #3: consent revocation is a state-changing compliance write.
    await auditServerEvent(req, 'compliance.revokeConsent', 'compliance', {
      uid,
      purpose,
    });
    return res.json({ ok: true });
  } catch (err) {
    if (err instanceof ComplianceError) {
      return res.status(err.httpStatus).json({ error: err.code, message: err.message });
    }
    logger.error(
      'compliance_revoke_consent_failed',
      err instanceof Error ? err : new Error(String(err)),
      { uid, purpose },
    );
    captureRouteError(err, 'compliance.revoke_consent', { uid, purpose });
    return res.status(500).json({ error: 'internal_error' });
  }
});

router.get('/consent', verifyAuth, async (req, res) => {
  const uid = req.user!.uid;
  try {
    const status = await getConsentStatus(getDb(), uid);
    return res.json({ uid, consents: status });
  } catch (err) {
    logger.error(
      'compliance_get_consent_failed',
      err instanceof Error ? err : new Error(String(err)),
      { uid },
    );
    captureRouteError(err, 'compliance.get_consent', { uid });
    return res.status(500).json({ error: 'internal_error' });
  }
});

// ---------------------------------------------------------------------------
// Data-subject requests
// ---------------------------------------------------------------------------

// Sprint 28 Bucket B3 — Zod schema for the data-subject request endpoint.
// The user-spec asked for `kind` + `targetUid` + `reason`; we map those to
// the existing wire field names (`type` is the existing `kind` enum, and
// `reason` is preserved separately from rectificationPayload) so the contract stays
// backward-compatible. Sprint 29 H17: legacy `VALID_REQUEST_TYPES.includes`
// + `typeof rectificationPayload` guards removed — Zod enum + z.record are
// the single source of truth.
const dataRequestSchema = z.object({
  type: z.enum(['access', 'rectification', 'erasure', 'portability']),
  // Optional structured payload for rectification requests.
  rectificationPayload: z.record(z.string(), z.unknown()).optional(),
  // Optional human-readable reason — recorded in the audit row.
  reason: z.string().max(1024).optional(),
  // Optional admin-on-behalf-of target uid. Most subjects act on themselves
  // (the auth uid), but DPO operations may target another uid.
  targetUid: z.string().min(1).max(128).optional(),
  // Sprint 31 Bucket MM — country of the data subject (ISO 3166-1 alpha-2)
  // and optional data-residency override. Used to pick the strictest
  // privacy regime deadline.
  subjectCountry: z.string().min(2).max(8).optional(),
  dataResidency: z.string().min(2).max(8).optional(),
});

router.post('/data-request', verifyAuth, validate(dataRequestSchema), async (req, res) => {
  const uid = req.user!.uid;
  const { type, rectificationPayload, subjectCountry, dataResidency, reason, targetUid } =
    req.body as z.infer<typeof dataRequestSchema>;
  const subjectUid = targetUid ?? uid;

  // Sprint 31 Bucket MM — compute the strictest applicable deadline based
  // on subject country + processing residency. Default to LGPD's 15-day
  // floor when nothing is provided so we never silently downgrade.
  const activeRegimes = getActiveRegimes({
    country: subjectCountry,
    dataResidency,
  });
  const appliedDeadline = strictestDeadlineDays(activeRegimes);
  const strictest = getMostStrictRegime(activeRegimes);
  if (appliedDeadline !== null) {
    logger.info('compliance_data_request_deadline_applied', {
      uid,
      subjectCountry: subjectCountry ?? null,
      dataResidency: dataResidency ?? null,
      regimes: activeRegimes.map((r) => r.code),
      appliedDeadlineDays: appliedDeadline,
      strictestRegime: strictest?.code ?? null,
    });
  }

  try {
    if (subjectUid !== uid) {
      if (!(await assertAdminCaller(req, res))) return undefined;
      if (!(await assertTargetInCallerTenant(res, uid, subjectUid))) return undefined;
    }
    const request = await requestDataAccess(getDb(), subjectUid, type, {
      requestedByUid: uid,
      reason,
      rectificationPayload,
      subjectCountry,
      dataResidency,
    });
    // CLAUDE.md #3: data-subject request creation is a state-changing write.
    await auditServerEvent(req, 'compliance.dataRequest', 'compliance', {
      uid,
      targetUid: subjectUid,
      requestId: request.id,
      type,
      ...(reason !== undefined ? { reason } : {}),
    });
    return res.status(201).json({
      ok: true,
      request,
      // Surfaced so the client can render "responderemos en N días".
      deadlineDays: appliedDeadline,
      regimes: activeRegimes.map((r) => r.code),
    });
  } catch (err) {
    if (err instanceof ComplianceError) {
      return res.status(err.httpStatus).json({ error: err.code });
    }
    logger.error(
      'compliance_data_request_failed',
      err instanceof Error ? err : new Error(String(err)),
      { uid, type },
    );
    captureRouteError(err, 'compliance.data_request', { uid, type });
    return res.status(500).json({ error: 'internal_error' });
  }
});

router.get('/data-requests', verifyAuth, async (_req, res) => {
  const uid = _req.user!.uid;
  try {
    // Tarea P1 privacidad: bandeja de seguimiento del usuario. El uid
    // SIEMPRE viene de auth (no del cliente) — la defensa está en el
    // service (where uid==) y se refuerza acá.
    const requests = await listDataAccessRequests(getDb(), uid);
    return res.json({ requests });
  } catch (err) {
    logger.error(
      'compliance_list_requests_failed',
      err instanceof Error ? err : new Error(String(err)),
      { uid },
    );
    captureRouteError(err, 'compliance.list_requests', { uid });
    return res.status(500).json({ error: 'internal_error' });
  }
});

router.get('/data-request/:id', verifyAuth, async (req, res) => {
  const uid = req.user!.uid;
  const requestId = scalarRouteParams(req.params).id;
  if (!requestId || requestId.length > 128) {
    return res.status(400).json({ error: 'invalid_id' });
  }
  try {
    const request = await getDataAccessRequest(getDb(), requestId);
    if (!request) {
      return res.status(404).json({ error: 'not_found' });
    }
    // Tenant isolation: a user can only see their own requests.
    if (request.uid !== uid) {
      return res.status(403).json({ error: 'forbidden' });
    }
    return res.json({ request });
  } catch (err) {
    logger.error(
      'compliance_get_request_failed',
      err instanceof Error ? err : new Error(String(err)),
      { uid, requestId },
    );
    captureRouteError(err, 'compliance.get_request', { uid, requestId });
    return res.status(500).json({ error: 'internal_error' });
  }
});

// ---------------------------------------------------------------------------
// Inline export (small payloads). For large exports a worker should
// produce a signed URL and stash it in `exportedToUrl` via
// `processDataAccessRequest`. This endpoint is a simple-case fallback and
// only returns the user's own data.
// ---------------------------------------------------------------------------

router.get('/data-export/:requestId', verifyAuth, async (req, res) => {
  const uid = req.user!.uid;
  const requestId = scalarRouteParams(req.params).requestId;
  try {
    const request = await getDataAccessRequest(getDb(), requestId);
    if (!request) {
      return res.status(404).json({ error: 'not_found' });
    }
    if (request.uid !== uid) {
      return res.status(403).json({ error: 'forbidden' });
    }
    if (request.type !== 'access' && request.type !== 'portability') {
      return res.status(400).json({ error: 'request_not_exportable' });
    }
    const exported = await exportUserData(getDb(), uid);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="praeventio-export-${uid}.json"`,
    );
    return res.status(exported.incomplete.length > 0 ? 207 : 200).json(exported);
  } catch (err) {
    logger.error(
      'compliance_data_export_failed',
      err instanceof Error ? err : new Error(String(err)),
      { uid, requestId },
    );
    captureRouteError(err, 'compliance.data_export', { uid, requestId });
    return res.status(500).json({ error: 'internal_error' });
  }
});

// ---------------------------------------------------------------------------
// DSAR machine-readable bundle (GDPR art.20 + Ley 21.719 art.16)
// Devuelve manifest.yaml + data.jsonl + data.csv concatenados con
// separadores RFC-style. La alternativa "format=zip" (archivo ZIP real)
// queda como PR separado; esta primera entrega ya cumple con
// "machine-readable structured commonly used" para auditores.
// ---------------------------------------------------------------------------
router.get('/data-export/:requestId/bundle', verifyAuth, async (req, res) => {
  const uid = req.user!.uid;
  const requestId = scalarRouteParams(req.params).requestId;
  try {
    const request = await getDataAccessRequest(getDb(), requestId);
    if (!request) {
      return res.status(404).json({ error: 'not_found' });
    }
    if (request.uid !== uid) {
      return res.status(403).json({ error: 'forbidden' });
    }
    if (request.type !== 'access' && request.type !== 'portability') {
      return res.status(400).json({ error: 'request_not_exportable' });
    }
    const exported = await exportUserData(getDb(), uid);
    // Misma lógica de régimen que POST /data-request — el bundle
    // declara los regímenes aplicables al titular para que el auditor
    // vea qué marco jurídico se aplicó.
    const subjectCountry: string | undefined = (request as { subjectCountry?: string })
      .subjectCountry;
    const dataResidency: string | undefined = (request as { dataResidency?: string })
      .dataResidency;
    const activeRegimes = getActiveRegimes({
      country: subjectCountry,
      dataResidency,
    }).map((r) => r.code);
    const { body, contentType } = buildCombinedBundle({
      uid,
      requestId,
      exportedData: exported as Record<string, unknown>,
      generatedAt: new Date(),
      applicableRegimes: activeRegimes,
      incomplete: exported.incomplete,
    });
    res.setHeader('Content-Type', contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="praeventio-dsar-${uid}.txt"`,
    );
    return res.status(exported.incomplete.length > 0 ? 207 : 200).send(body);
  } catch (err) {
    logger.error(
      'compliance_data_export_bundle_failed',
      err instanceof Error ? err : new Error(String(err)),
      { uid, requestId },
    );
    captureRouteError(err, 'compliance.data_export_bundle', { uid, requestId });
    return res.status(500).json({ error: 'internal_error' });
  }
});

// ---------------------------------------------------------------------------
// Admin ARCO processing (Ley 21.719 roadmap G-8, P0)
//
// Until 2026-06 `processDataAccessRequest` and `eraseUserData` existed in
// src/services/compliance/ley19628.ts with NO route invoking them, so a
// data subject's access/erasure request stayed `pending` forever. These
// two endpoints close the loop:
//
//   • POST /admin/data-request/:id/process — completes an access /
//     portability request. The export itself is served by the existing
//     owner-only GET /data-export/:requestId, so the completed row points
//     there (`exportedToUrl`) instead of duplicating PII into a new store.
//   • POST /admin/data-request/:id/erase — executes an approved erasure.
//     DESTRUCTIVE: requires body `{ confirm: "<requestId>" }` and writes
//     audit_logs BEFORE (arco_erasure_started) and AFTER
//     (arco_erasure_executed). Always erases with `keepLegalRecords: true`
//     — audit_logs / incidents / sos_alerts have a 7-year retention window
//     (Ley 16.744 / DS 594) and purging them is a separate legal decision
//     that deliberately has no HTTP surface.
// ---------------------------------------------------------------------------

const REQUEST_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Server-authoritative admin gate (same contract as admin.ts'
 * assertAdminCaller): re-reads the caller's role from Firebase Auth custom
 * claims so nothing in the client token or body can escalate. Writes the
 * 401/403 response and returns false when the caller is not an admin.
 */
async function assertAdminCaller(
  req: { user?: { uid?: string } },
  res: { status(code: number): { json(body: unknown): unknown } },
): Promise<boolean> {
  const callerUid = req.user?.uid;
  if (!callerUid) {
    res.status(401).json({ error: 'unauthorized' });
    return false;
  }
  const callerRecord = await getAuth().getUser(callerUid);
  if (!isAdminRole(callerRecord.customClaims?.role)) {
    res.status(403).json({ error: 'forbidden_requires_admin' });
    return false;
  }
  return true;
}

router.post('/admin/data-request/:id/process', verifyAuth, async (req, res) => {
  const callerUid = req.user!.uid;
  const requestId = scalarRouteParams(req.params).id;
  if (!REQUEST_ID_REGEX.test(requestId)) {
    return res.status(400).json({ error: 'invalid_id' });
  }
  try {
    if (!(await assertAdminCaller(req, res))) return undefined;

    const existing = await getDataAccessRequest(getDb(), requestId);
    if (!existing) {
      return res.status(404).json({ error: 'not_found' });
    }
    if (!(await assertTargetInCallerTenant(res, callerUid, existing.uid))) return undefined;
    if (existing.type !== 'access' && existing.type !== 'portability') {
      // Erasure goes through the confirmed /erase endpoint; rectification
      // has no automated apply path yet (manual via support + audit).
      return res.status(400).json({ error: 'request_not_processable' });
    }

    const processed = await processDataAccessRequest(getDb(), requestId, {
      // The data lives behind the existing owner-only inline export
      // endpoint — point the completed request there rather than copying
      // PII into a second location.
      onExport: async (r) => ({ downloadUrl: `/api/compliance/data-export/${r.id}` }),
    });

    // CLAUDE.md #3/#14: state-changing compliance op → audited, awaited,
    // identity stamped from the verified token inside auditServerEvent.
    await auditServerEvent(req, 'arco_access_processed', 'compliance', {
      requestId,
      targetUid: existing.uid,
      type: existing.type,
      status: processed.status,
    });

    return res.json({ ok: true, request: processed });
  } catch (err) {
    if (err instanceof ComplianceError) {
      return res.status(err.httpStatus).json({ error: err.code });
    }
    logger.error(
      'compliance_admin_process_request_failed',
      err instanceof Error ? err : new Error(String(err)),
      { callerUid, requestId },
    );
    captureRouteError(err, 'compliance.admin_process_request', { callerUid, requestId });
    return res.status(500).json({ error: 'internal_error' });
  }
});

router.post('/admin/data-request/:id/erase', verifyAuth, async (req, res) => {
  const callerUid = req.user!.uid;
  const requestId = scalarRouteParams(req.params).id;
  if (!REQUEST_ID_REGEX.test(requestId)) {
    return res.status(400).json({ error: 'invalid_id' });
  }
  try {
    if (!(await assertAdminCaller(req, res))) return undefined;

    // Destructive-op friction: the operator must echo the request id back.
    const { confirm } = (req.body ?? {}) as { confirm?: unknown };
    if (typeof confirm !== 'string' || confirm !== requestId) {
      return res.status(400).json({
        error: 'confirm_required',
        message: 'Destructive operation: body.confirm must equal the request id.',
      });
    }

    const existing = await getDataAccessRequest(getDb(), requestId);
    if (!existing) {
      return res.status(404).json({ error: 'not_found' });
    }
    if (!(await assertTargetInCallerTenant(res, callerUid, existing.uid))) return undefined;
    if (existing.type !== 'erasure') {
      return res.status(400).json({ error: 'not_an_erasure_request' });
    }
    if (existing.status === 'completed') {
      // Idempotent: never run a second destructive sweep for the same row.
      return res.json({ ok: true, request: existing, alreadyCompleted: true });
    }

    // Audit BEFORE the destructive sweep so a mid-flight crash still leaves
    // a trace of who started it.
    await auditServerEvent(req, 'arco_erasure_started', 'compliance', {
      requestId,
      targetUid: existing.uid,
    });

    // keepLegalRecords is intentionally NOT caller-controllable (see block
    // comment above). Note: the sweep deletes the subject's own
    // compliance_data_requests rows (they carry the uid), so we re-persist
    // the request row afterwards as compliance evidence via set(merge) —
    // a plain processDataAccessRequest update() would hit NOT_FOUND.
    //
    // [P0][privacidad] Unified erasure: anonymizeUser FIRST (disable Auth +
    // revoke sessions + claims anonymized + scrub PII + immutable proof) so a
    // mid-flight failure never leaves a live account behind a 'completed'
    // request. eraseUserData then sweeps the top-level exportable collections.
    // This closes the gap where 'Mis datos' left a fully active Firebase
    // account after reporting 'completed'.
    const anonymizeResult = await anonymizeUser(
      { authAdmin: getAuth, db: getFirestore() },
      { uid: existing.uid },
    );
    const result = await eraseUserData(getDb(), existing.uid, { keepLegalRecords: true });

    const completedAt = Date.now();
    // Preserve only the request provenance, not arbitrary pre-erasure payloads.
    const completedRequest = {
      uid: existing.uid,
      type: existing.type,
      status: 'completed',
      requestedAt: existing.requestedAt,
      completedAt,
      ...(typeof existing.requestedByUid === 'string'
        ? { requestedByUid: existing.requestedByUid } : {}),
      ...(typeof existing.reason === 'string' ? { reason: existing.reason } : {}),
    };
    await getDb().collection(REQUESTS_COLLECTION).doc(requestId).set(
      completedRequest,
      { merge: true },
    );

    await auditServerEvent(req, 'arco_erasure_executed', 'compliance', {
      requestId,
      targetUid: existing.uid,
      erased: result.erased,
      preserved: result.preserved,
      authDisabled: anonymizeResult.applied,
      anonymizationEvent: `anonymization_events/${existing.uid}`,
    });

    return res.json({
      ok: true,
      request: { id: requestId, ...completedRequest },
      result,
      anonymization: {
        applied: anonymizeResult.applied,
        authDisabled: true,
        fieldsRedacted: anonymizeResult.fieldsRedacted,
        proof: `anonymization_events/${existing.uid}`,
      },
    });
  } catch (err) {
    if (err instanceof ComplianceError) {
      return res.status(err.httpStatus).json({ error: err.code });
    }
    logger.error(
      'compliance_admin_erase_failed',
      err instanceof Error ? err : new Error(String(err)),
      { callerUid, requestId },
    );
    captureRouteError(err, 'compliance.admin_erase', { callerUid, requestId });
    return res.status(500).json({ error: 'internal_error' });
  }
});

// ── F.2 compliance traffic light ─────────────────────────────────────────
//
//   GET /api/compliance/:projectId/traffic-light
//
// Project-member-gated. Builds a REAL ProjectProfile from the stored project
// doc and computes the deterministic legal-obligation traffic light via the
// shared engine. Categories whose backing data is NOT yet wired
// (documentation/training/epp/occupational_health/maintenance/audits/
// emergencies) are returned as 'unknown' ("sin datos") — NEVER fabricated as
// green — by `applyCoverage`. No Math.random, no synthetic items.

const PROJECT_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;

router.get('/:projectId/traffic-light', verifyAuth, async (req, res) => {
  const callerUid = req.user!.uid;
  const { projectId } = scalarRouteParams(req.params);
  if (!PROJECT_ID_REGEX.test(projectId)) {
    return res.status(400).json({ error: 'project_id_required' });
  }

  const db = getFirestore();
  try {
    await assertProjectMember(callerUid, projectId, db);
  } catch (err) {
    if (err instanceof ProjectMembershipError) {
      return res.status(403).json({ error: 'forbidden' });
    }
    throw err;
  }

  try {
    const snap = await db.collection('projects').doc(projectId).get();
    if (!snap.exists) {
      return res.status(404).json({ error: 'project_not_found' });
    }
    const data = (snap.data() ?? {}) as Record<string, unknown>;

    // REAL profile from stored project fields. Missing fields simply don't
    // trigger their rules — honest, not fabricated.
    const profile = {
      workersCount: typeof data.workersCount === 'number' ? data.workersCount : 0,
      industry: resolveComplianceSector(data),
      presentRisks: Array.isArray(data.presentRisks)
        ? data.presentRisks.filter((r): r is string => typeof r === 'string')
        : undefined,
      hasHazmat: typeof data.hasHazmat === 'boolean' ? data.hasHazmat : undefined,
      hasSubcontractors:
        typeof data.hasSubcontractors === 'boolean' ? data.hasSubcontractors : undefined,
    };

    // Only the legal category has a real data source wired today; the
    // expirable/findings-driven categories stay 'sin datos' until their
    // ETL lands. attendedLegalRuleIds is empty: the system has no record of
    // attendance, so applicable critical obligations show as pending.
    const engineResult = computeTrafficLight({
      profile,
      expirableItems: [],
      attendedLegalRuleIds: [],
      openFindings: [],
    });
    const sourced = new Set<ComplianceCategory>(['legal']);
    const view = applyCoverage(engineResult, sourced);

    return res.json({ result: view });
  } catch (err) {
    logger.error('compliance.traffic_light.error', err, { projectId, callerUid });
    captureRouteError(err, 'compliance.trafficLight', { projectId, callerUid });
    return res.status(500).json({ error: 'internal_error' });
  }
});

export default router;

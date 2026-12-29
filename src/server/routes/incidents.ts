// Praeventio Guard — Sprint 33 wire W4 (2026-05-17).
//
// POST /api/incidents/report — punto canónico para reportar near-miss,
// incidente o post-mortem. Cierra el TODO histórico de
// `services/incidents/incidentRagService.ts` línea 8 ("no hay reportIncident()
// claramente identificable") y wireas los hooks de gamificación POSITIVA:
//
//   • incidentType === 'near_miss' | 'incident' → awardXp('near_miss_reported', 10, ctx)
//   • incidentType === 'post_mortem'            → awardXp('incident_post_mortem_completed', 50, ctx)
//
// Directiva del producto (positivo-only): reportar SIEMPRE suma XP — la
// cultura de seguridad se construye reforzando la observación temprana, no
// castigando al portador de malas noticias. Ver `services/gamification/
// positiveXp.ts` para la justificación type-level del chokepoint.
//
// Middleware stack:
//   verifyAuth → idempotencyKey() → validate(zodSchema) → handler
//
// uid SIEMPRE viene del token verificado (`req.user!.uid`) — nunca del body.
// El tenantId NUNCA viene del body; se resuelve desde `projects/{projectId}`
// igual que /api/emergency/sos y /api/commute (defensa contra cross-tenant
// writes).
//
// Path Firestore: `tenants/{tenantId}/projects/{projectId}/incidents/{id}`.
// El servicio interno también indexa el resumen en
// `incident_vectors/{tenantId}/items/{id}` para RAG (best-effort).

import { Router } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import type { Request } from 'express';
import { z } from 'zod';
import { verifyAuth } from '../middleware/verifyAuth.js';
import { idempotencyKey } from '../middleware/idempotencyKey.js';
import { validate } from '../middleware/validate.js';
import {
  assertProjectMember,
  ProjectMembershipError,
} from '../../services/auth/projectMembership.js';
import { logger } from '../../utils/logger.js';
import { captureRouteError } from '../middleware/captureRouteError.js';
import {
  reportIncident,
  type ReportIncidentDeps,
  type ReportIncidentInput,
} from '../../services/incidents/incidentRagService.js';
import { awardXp } from '../../services/gamification/positiveXp.js';
import { generateIncidentEmbedding } from '../../services/ragService.js';
import { serverWriteNodes } from '../services/serverZkNodeWriter.js';
import type {
  IncidentReportZkNodeType,
  RiskNodePayload,
  RiskNodeSeverity,
} from '../../services/zettelkasten/types.js';

import { FieldValue, getFirestore } from 'firebase-admin/firestore';

const router = Router();

// Per-uid rate limiter — mismo shape que commuteLimiter (30 req / 15 min).
// Reportar incidentes desde el campo NUNCA debería pasar de unos pocos
// por turno; 30 por 15min cubre operaciones legítimas + retries offline.
export const incidentsLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: (req: Request) =>
    req.user?.uid || ipKeyGenerator(req.ip ?? '') || 'anonymous',
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados reportes de incidentes. Intenta de nuevo en 15 minutos.' },
});

export const INCIDENT_ZK_EVENT_TYPES = [
  'near-miss',
  'first-aid-event',
  'lost-time-injury',
  'restricted-work-injury',
  'medical-treatment-injury',
  'fatality',
  'property-damage',
  'environmental-spill',
  'fire-event',
  'explosion-event',
  'electric-arc-event',
  'fall-from-height',
  'struck-by',
  'caught-in-between',
  'overexertion-event',
  'exposure-acute',
  'exposure-chronic-flag',
  'asphyxiation-risk-event',
  'crush-event',
  'cut-laceration',
  'burn-thermal',
  'burn-chemical',
  'burn-electrical',
  'gas-release-event',
  'odor-anomaly-report',
  'noise-overexposure-event',
  'vibration-overexposure-event',
  'stop-work-issued',
  'stop-work-lifted',
  'sif-precursor',
  'safety-alert-broadcast',
  'falling-objects',
] as const satisfies ReadonlyArray<IncidentReportZkNodeType>;

/**
 * PR F8-3 (Ola 4) — Pure deterministic classifier mapping a reported incident
 * onto one of the 32 canonical `EVENTS_INCIDENTS_NODES` IDs for `incidents.ts`.
 */
export function classifyIncidentZkType(input: {
  incidentType: 'near_miss' | 'incident' | 'post_mortem';
  severity: 'low' | 'med' | 'high' | 'critical';
  description: string;
  zkEventType?: IncidentReportZkNodeType;
}): IncidentReportZkNodeType {
  if (input.zkEventType) return input.zkEventType;
  const text = input.description.toLowerCase();
  if (/explosi[oó]n/.test(text)) return 'explosion-event';
  if (/incendio|\bfuego\b/.test(text)) return 'fire-event';
  if (/arco el[eé]ctrico/.test(text)) return 'electric-arc-event';
  if (/fuga de gas|liberaci[oó]n de gas/.test(text)) return 'gas-release-event';
  if (/derrame/.test(text)) return 'environmental-spill';
  if (/ca[ií]da de objetos|objeto que cay[oó]|falling object/.test(text)) return 'falling-objects';
  if (/ca[ií]da (?:de|desde) altura/.test(text)) return 'fall-from-height';
  if (/atrapamiento|atrapado/.test(text)) return 'caught-in-between';
  if (/golpe(?:ado)? por/.test(text)) return 'struck-by';
  if (/aplastamiento/.test(text)) return 'crush-event';
  if (/corte|laceraci[oó]n/.test(text)) return 'cut-laceration';
  if (/quemadura qu[ií]mica/.test(text)) return 'burn-chemical';
  if (/quemadura el[eé]ctrica/.test(text)) return 'burn-electrical';
  if (/quemadura/.test(text)) return 'burn-thermal';
  if (/asfixia|espacio confinado/.test(text)) return 'asphyxiation-risk-event';
  if (/sobreesfuerzo/.test(text)) return 'overexertion-event';
  if (/ruido|prexor/.test(text)) return 'noise-overexposure-event';
  if (/vibraci[oó]n/.test(text)) return 'vibration-overexposure-event';
  if (/\bolor\b/.test(text)) return 'odor-anomaly-report';
  if (/exposici[oó]n cr[oó]nica/.test(text)) return 'exposure-chronic-flag';
  if (/exposici[oó]n aguda/.test(text)) return 'exposure-acute';
  if (/fatal|mortal|falleci/.test(text)) return 'fatality';
  if (/tiempo perdido|\blti\b/.test(text)) return 'lost-time-injury';
  if (/trabajo restringido/.test(text)) return 'restricted-work-injury';
  if (/tratamiento m[eé]dico/.test(text)) return 'medical-treatment-injury';
  if (/primeros auxilios/.test(text)) return 'first-aid-event';
  if (/da[nñ]o material|propiedad/.test(text)) return 'property-damage';
  if (/stop[- ]work.*levantad|levant.*detenci[oó]n/.test(text)) return 'stop-work-lifted';
  if (/stop[- ]work|detenci[oó]n de trabajo/.test(text)) return 'stop-work-issued';
  if (/alerta masiva|safety alert/.test(text)) return 'safety-alert-broadcast';
  if (/\bsif\b|precursor/.test(text)) return 'sif-precursor';
  if (input.incidentType === 'near_miss') return 'near-miss';
  if (input.severity === 'critical') return 'sif-precursor';
  return 'first-aid-event';
}

const reportIncidentSchema = z.object({
  projectId: z.string().min(1).max(128),
  incidentType: z.enum(['near_miss', 'incident', 'post_mortem']),
  severity: z.enum(['low', 'med', 'high', 'critical']),
  description: z.string().min(1).max(4000),
  location: z.string().max(256).optional(),
  witnesses: z.array(z.string().min(1).max(128)).max(50).optional(),
  ts: z.string().datetime().optional(),
  // Opcional — caller offline-first puede pasar un id deterministico.
  id: z.string().min(1).max(128).optional(),
  // Opcional (PR F8-3) — clasificación canónica explícita del nodo ZK.
  zkEventType: z.enum(INCIDENT_ZK_EVENT_TYPES).optional(),
});

/** Resuelve tenantId desde el project doc. Null si no existe o falta el campo. */
async function tenantIdFor(projectId: string): Promise<string | null> {
  const db = getFirestore();
  const snap = await db.collection('projects').doc(projectId).get();
  if (!snap.exists) return null;
  const data = snap.data() ?? {};
  const tid = (data as { tenantId?: unknown }).tenantId;
  return typeof tid === 'string' && tid.length > 0 ? tid : null;
}

router.post(
  '/report',
  verifyAuth,
  incidentsLimiter,
  idempotencyKey(),
  validate(reportIncidentSchema),
  async (req, res) => {
    const callerUid = req.user!.uid;
    const callerEmail: string | null = req.user!.email ?? null;
    const payload = req.validated as z.infer<typeof reportIncidentSchema>;

    const db = getFirestore();
    try {
      await assertProjectMember(callerUid, payload.projectId, db);
    } catch (err) {
      if (err instanceof ProjectMembershipError) {
        return res.status(err.httpStatus).json({ error: 'forbidden' });
      }
      throw err;
    }

    const tenantId = await tenantIdFor(payload.projectId);
    if (!tenantId) {
      return res.status(400).json({ error: 'project_missing_tenant' });
    }

    try {
      const input: ReportIncidentInput = {
        tenantId,
        projectId: payload.projectId,
        id: payload.id,
        incidentType: payload.incidentType,
        severity: payload.severity,
        description: payload.description,
        location: payload.location,
        witnesses: payload.witnesses,
        ts: payload.ts,
      };
      const deps: ReportIncidentDeps = {
        db: db as unknown as ReportIncidentDeps['db'],
        embed: generateIncidentEmbedding,
        toVector: (vec) => FieldValue.vector(vec),
        now: () => FieldValue.serverTimestamp(),
        awardXp,
      };
      const result = await reportIncident(callerUid, input, deps);
      if (!result.ok) {
        logger.warn('incident_report_rejected', {
          uid: callerUid,
          projectId: payload.projectId,
          reason: result.reason,
        });
        return res.status(400).json({ error: result.reason });
      }

      // PR F8-3 (Ola 4) — Best-effort canonical ZK node emission (no PII).
      // Must never fail or delay the core safety incident report path.
      const zkType = classifyIncidentZkType({
        incidentType: payload.incidentType,
        severity: payload.severity,
        description: payload.description,
        zkEventType: payload.zkEventType,
      });
      const zkSeverity: RiskNodeSeverity =
        payload.severity === 'med' ? 'medium' : payload.severity;
      const zkPayload: RiskNodePayload = {
        title: `Evento ${zkType} (${payload.incidentType})`,
        description: payload.description.slice(0, 512),
        type: zkType,
        severity: zkSeverity,
        metadata: {
          incidentId: result.incidentId,
          incidentType: payload.incidentType,
          severity: zkSeverity,
          hasLocation: Boolean(payload.location),
        },
        connections: [payload.projectId],
        references: ['Ley 16.744'],
      };
      try {
        await serverWriteNodes(
          [zkPayload],
          { projectId: payload.projectId },
          { createdBy: callerUid, createdByEmail: callerEmail },
        );
      } catch (zkErr: unknown) {
        logger.warn('incident_zk_emit_failed', {
          uid: callerUid,
          incidentId: result.incidentId,
          zkType,
          message: zkErr instanceof Error ? zkErr.message : String(zkErr),
        });
      }

      // Audit log (Sprint 13 pattern — module='incidents').
      try {
        await db.collection('audit_logs').add({
          action: 'incident.reported',
          module: 'incidents',
          details: {
            incidentId: result.incidentId,
            incidentType: payload.incidentType,
            severity: payload.severity,
            indexed: result.indexed,
            xpAwarded: result.xpAwarded,
          },
          userId: callerUid,
          userEmail: callerEmail,
          projectId: payload.projectId,
          timestamp: FieldValue.serverTimestamp(),
          ip: req.ip ?? null,
          userAgent: req.header('user-agent') ?? null,
        });
      } catch (auditErr: any) {
        // Audit failure must NOT break the report path — log and continue.
        logger.warn('incident_audit_log_failed', {
          uid: callerUid,
          incidentId: result.incidentId,
          message: auditErr?.message,
        });
      }

      return res.json({
        success: true,
        incidentId: result.incidentId,
        path: result.path,
        xpAwarded: result.xpAwarded,
        indexed: result.indexed,
      });
    } catch (error: any) {
      logger.error('incident_report_failed', {
        uid: callerUid,
        projectId: payload.projectId,
        message: error?.message,
      });
      captureRouteError(error, 'incidents.report', {
        callerUid,
        projectId: payload.projectId,
        tenantId,
      });
      return res.status(500).json({ error: 'incident_report_failed' });
    }
  },
);

export default router;

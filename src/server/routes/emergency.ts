// Praeventio Guard — Sprint 14.
//
// POST /api/emergency/sos — worker-initiated SOS alert.
// POST /api/emergency/notify-brigada — supervisor-initiated brigade activation
//   (P130-01: supports `simulation: true` dry-run without FCM fan-out and
//    enforces SUPERVISOR_ROLES on real alerts).
// POST /api/emergency/delivery — authoritative ACK for check-in, triage and
//   project emergency lifecycle packets.
// POST /api/emergency/dispatch-summary — server-side audit for dispatch summary.

import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import type { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { verifyAuth } from '../middleware/verifyAuth.js';
import { idempotencyKey } from '../middleware/idempotencyKey.js';
import { validate } from '../middleware/validate.js';
import {
  assertProjectMember,
  ProjectMembershipError,
} from '../../services/auth/projectMembership.js';
import { logger } from '../../utils/logger.js';
import { sendMulticastChunked } from '../utils/fcmMulticast.js';
import { captureRouteError } from '../middleware/captureRouteError.js';
import { auditServerEvent } from '../middleware/auditLog.js';
import emergencyAuditedWritesRouter from './emergencyAuditedWrites.js';

import { tracedAsync } from '../../services/observability/tracing.js';
import { EmailService } from '../../services/email/resendService.js';
import { sosBackupTemplate } from '../../services/email/templates.js';

import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import type { Messaging, MulticastMessage } from 'firebase-admin/messaging';


export const sosLimiterKey = (req: Request): string =>
  req.user?.uid ?? '__sos_limiter_no_uid__';

export const sosLimiter = rateLimit({
  windowMs: 60_000,
  max: 10,
  keyGenerator: sosLimiterKey,
  skip: () => process.env.E2E_MODE === '1' && process.env.NODE_ENV !== 'production',
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiadas alertas SOS. Espera un momento.' },
});

export const SOS_IDEMPOTENCY_STALE_MS = 5_000;

const SUPERVISOR_ROLES = new Set(['supervisor', 'gerente', 'prevencionista', 'admin']);

const USER_TOKEN_CACHE_TTL_MS = 5 * 60_000; // 5 minutes
const userTokenCache = new Map<string, { tokens: string[]; expiresAt: number }>();

export function __clearUserTokenCache(): void {
  userTokenCache.clear();
}

async function getUserTokensCached(
  uid: string,
  db: FirebaseFirestore.Firestore,
): Promise<string[]> {
  const now = Date.now();
  const hit = userTokenCache.get(uid);
  if (hit && hit.expiresAt > now) {
    return hit.tokens;
  }
  let tokens: string[] = [];
  try {
    const snap = await db.collection('users').doc(uid).get();
    if (snap.exists) {
      const raw = (snap.data() as { fcmTokens?: string[] } | undefined)?.fcmTokens;
      if (Array.isArray(raw)) {
        tokens = raw.filter((t): t is string => typeof t === 'string' && t.length > 0);
      }
    }
  } catch (err: any) {
    logger.warn('sos_user_token_lookup_failed', { uid, message: err?.message });
    return [];
  }
  userTokenCache.set(uid, { tokens, expiresAt: now + USER_TOKEN_CACHE_TTL_MS });
  return tokens;
}

function isFiniteNumber(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n);
}

interface GeoPoint {
  lat: number;
  lng: number;
}

function validateGeo(g: unknown): GeoPoint | null {
  if (g == null || typeof g !== 'object') return null;
  const lat = (g as { lat?: unknown }).lat;
  const lng = (g as { lng?: unknown }).lng;
  if (!isFiniteNumber(lat) || !isFiniteNumber(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

type EmergencyPushPayload = {
  title: string;
  body: string;
  data?: Record<string, string>;
};

export const PRAEVENTIO_EMERGENCY_CHANNEL_ID = 'praeventio_emergency';

export function buildEmergencyMulticastMessage(
  tokens: string[],
  payload: EmergencyPushPayload,
): MulticastMessage {
  return {
    tokens,
    notification: { title: payload.title, body: payload.body },
    data: payload.data ?? {},
    android: {
      priority: 'high',
      notification: {
        channelId: PRAEVENTIO_EMERGENCY_CHANNEL_ID,
        sound: 'default',
      },
    },
    apns: {
      headers: {
        'apns-priority': '10',
        'apns-push-type': 'alert',
        'apns-expiration': '0',
      },
      payload: {
        aps: {
          alert: { title: payload.title, body: payload.body },
          sound: { critical: true, name: 'default', volume: 1 },
        },
      },
    },
  };
}

export async function sendToProjectSupervisors(
  projectId: string,
  payload: EmergencyPushPayload,
  db: FirebaseFirestore.Firestore,
  messaging: Messaging,
): Promise<{ notified: number; failed: number; supervisorEmails: string[] }> {
  const membersSnap = await db.collection('projects').doc(projectId).collection('members').get();
  const tokenSet = new Set<string>();
  const supervisorEmails: string[] = [];

  const supervisorUids: string[] = [];
  for (const memberDoc of membersSnap.docs) {
    const data = memberDoc.data();
    if (!SUPERVISOR_ROLES.has(data?.role)) continue;

    if (typeof data?.fcmToken === 'string' && data.fcmToken) {
      tokenSet.add(data.fcmToken);
    }
    if (typeof data?.email === 'string' && data.email) {
      supervisorEmails.push(data.email);
    }
    supervisorUids.push(memberDoc.id);
  }

  const perMemberTokens = await Promise.all(
    supervisorUids.map((uid) => getUserTokensCached(uid, db)),
  );
  for (const userTokens of perMemberTokens) {
    for (const tok of userTokens) {
      tokenSet.add(tok);
    }
  }

  const tokens = Array.from(tokenSet);
  if (tokens.length === 0) {
    return { notified: 0, failed: 0, supervisorEmails };
  }
  const result = await sendMulticastChunked(
    messaging,
    tokens,
    buildEmergencyMulticastMessage(tokens, payload),
  );
  return {
    notified: result.successCount,
    failed: result.failureCount + result.errorCount,
    supervisorEmails,
  };
}

const AGENT_BEARER_PREFIX_RE = /^Bearer\s+(?:agk_|pk_)/i;

/**
 * V5-b (ADR-0021): isolate life-safety emergency routes from agent/B2D API
 * keys BEFORE auth, membership lookup, or sosLimiter can run.
 */
export function rejectAgentHeaderOnEmergency(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
  const hasAgentKeyHeader = Boolean(req.headers['x-agent-key']);
  if (hasAgentKeyHeader || AGENT_BEARER_PREFIX_RE.test(authHeader)) {
    logger.warn('emergency.agent_token_blocked', { path: req.path });
    res.status(403).json({ error: 'agent_forbidden_on_emergency_route' });
    return;
  }
  next();
}

/**
 * V5-b (ADR-0021): reject agent-scoped identities on req.user right after
 * verifyAuth and strictly BEFORE sosLimiter so a looping agent can never
 * trigger emergency fan-out or exhaust a human worker's SOS bucket.
 */
export function rejectAgentIdentityOnEmergency(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const u = req.user as
    | { isAgent?: boolean; agentKeyId?: string; tokenType?: string }
    | undefined;
  if (u?.isAgent === true || Boolean(u?.agentKeyId) || u?.tokenType === 'agent') {
    logger.warn('emergency.agent_identity_blocked', {
      path: req.path,
      agentKeyId: u?.agentKeyId ?? null,
    });
    res.status(403).json({ error: 'agent_forbidden_on_emergency_route' });
    return;
  }
  next();
}

const router = Router();
router.use(rejectAgentHeaderOnEmergency);

// Worker-initiated SOS — untouched by P130-01 role gate (any project member can SOS).
router.post(
  '/sos',
  verifyAuth,
  rejectAgentIdentityOnEmergency,
  sosLimiter,
  idempotencyKey({ inFlightStaleMs: SOS_IDEMPOTENCY_STALE_MS, routeLabel: '/api/emergency/sos' }),
  async (req, res) => {
  const callerUid = req.user!.uid;
  const callerEmail: string | null = req.user!.email ?? null;
  const { type, projectId, geo, timestamp } = req.body ?? {};

  if (type !== 'sos') {
    return res.status(400).json({ error: 'invalid_type' });
  }
  if (typeof projectId !== 'string' || projectId.length === 0 || projectId.length > 128) {
    return res.status(400).json({ error: 'invalid_projectId' });
  }
  if (timestamp !== undefined && timestamp !== null && typeof timestamp !== 'string') {
    return res.status(400).json({ error: 'invalid_timestamp' });
  }
  const validatedGeo = geo == null ? null : validateGeo(geo);
  if (geo != null && validatedGeo === null) {
    return res.status(400).json({ error: 'invalid_geo' });
  }

  const db = getFirestore();
  try {
    await assertProjectMember(callerUid, projectId, db);
  } catch (err) {
    if (err instanceof ProjectMembershipError) {
      return res.status(err.httpStatus).json({ error: 'forbidden' });
    }
    logger.error('sos_membership_check_failed', {
      uid: callerUid,
      projectId,
      message: err instanceof Error ? err.message : String(err),
    });
    captureRouteError(err, 'emergency.sos.membership', { projectId });
    return res.status(500).json({
      error: 'sos_failed',
      details: process.env.NODE_ENV === 'production' ? undefined : err instanceof Error ? err.message : String(err),
    });
  }

  try {
    const projectSnap = await db.collection('projects').doc(projectId).get();
    const tenantId: string =
      (projectSnap.exists && (projectSnap.data() as { tenantId?: string } | undefined)?.tenantId) ||
      projectId;
    const alertRef = await db
      .collection('tenants')
      .doc(tenantId)
      .collection('emergency_alerts')
      .add({
        type: 'sos',
        uid: callerUid,
        userEmail: callerEmail,
        projectId,
        geo: validatedGeo,
        clientTimestamp: timestamp ?? null,
        createdAt: FieldValue.serverTimestamp(),
      });
    try {
      await db.collection('audit_logs').add({
        action: 'emergency.sos',
        module: 'emergency',
        details: { projectId, alertId: alertRef.id, hasGeo: validatedGeo !== null },
        userId: callerUid,
        userEmail: callerEmail,
        projectId,
        timestamp: FieldValue.serverTimestamp(),
        ip: req.ip ?? null,
        userAgent: req.header('user-agent') ?? null,
      });
    } catch (auditErr: any) {
      logger.error('sos_audit_write_failed', {
        uid: callerUid,
        projectId,
        alertId: alertRef.id,
        message: auditErr?.message,
      });
      captureRouteError(auditErr, 'emergency.sos.audit', { projectId, alertId: alertRef.id });
    }

    let notified = 0;
    let pushFailed = 0;
    let supervisorEmails: string[] = [];
    try {
      const result = await tracedAsync(
        'emergency.sos.fanout',
        { tenantId, projectId, alertId: alertRef.id },
        () => sendToProjectSupervisors(
          projectId,
          {
            title: '🆘 SOS recibido',
            body: `Trabajador solicita ayuda en proyecto ${projectId}`,
            data: {
              projectId,
              alertId: alertRef.id,
              type: 'sos',
              uid: callerUid,
            },
          },
          db,
          getMessaging(),
        ),
      );
      notified = result.notified;
      pushFailed = result.failed;
      supervisorEmails = result.supervisorEmails;
    } catch (fcmErr: any) {
      logger.error('sos_fcm_fanout_failed', {
        uid: callerUid,
        projectId,
        message: fcmErr?.message,
      });
    }

    let emailedSupervisors = 0;
    const shouldEmailFallback =
      supervisorEmails.length > 0 && (notified === 0 || pushFailed > 0);
    if (shouldEmailFallback) {
      try {
        const emailService = EmailService.fromEnv();
        if (emailService) {
          const projectName: string =
            (projectSnap.exists && (projectSnap.data() as { name?: string } | undefined)?.name) ||
            projectId;
          const workerName: string =
            (req.user?.name as string | undefined) ||
            callerEmail ||
            callerUid;
          const html = sosBackupTemplate({
            worker: { name: workerName, id: callerUid },
            project: { id: projectId, name: projectName },
            location: validatedGeo,
            timestamp: new Date(),
            alertId: alertRef.id,
          });
          const batch = await emailService.sendBatch(
            supervisorEmails.map((email) => ({
              to: email,
              subject: `🚨 SOS — ${workerName} en ${projectName}`,
              html,
              tag: 'sos-backup',
            })),
          );
          emailedSupervisors = batch.sent;
          if (batch.failed > 0) {
            logger.warn('sos_email_partial_failure', {
              alertId: alertRef.id,
              sent: batch.sent,
              failed: batch.failed,
            });
          }
        }
      } catch (emailErr: any) {
        logger.error('sos_email_fallback_failed', {
          alertId: alertRef.id,
          message: emailErr?.message,
        });
      }
    }

    const delivered = notified > 0 || emailedSupervisors > 0;
    if (!delivered) {
      logger.warn('sos_zero_reach', {
        alertId: alertRef.id,
        projectId,
        notified,
        pushFailed,
        emailedSupervisors,
      });
    }
    return res.json({
      ok: true,
      delivered,
      alertId: alertRef.id,
      notified,
      emailedSupervisors,
    });
  } catch (error: any) {
    logger.error('sos_write_failed', {
      uid: callerUid,
      projectId,
      message: error?.message,
      stack: error?.stack?.split('\n').slice(0, 8).join('\n'),
    });
    captureRouteError(error, 'emergency.sos', { projectId });
    return res.status(500).json({
      error: 'sos_failed',
      details: process.env.NODE_ENV === 'production' ? undefined : error?.message,
    });
  }
});

const NotifyBrigadaSchema = z.object({
  projectId: z.string().min(1).max(128),
  emergencyType: z.enum([
    'fall',
    'sos',
    'medical',
    'fire',
    'gas',
    'collapse',
    'tsunami',
    'flood',
    'earthquake',
    'volcanic',
    'storm',
    'other',
  ]),
  message: z.string().max(500).optional(),
  /** P130-01: dry-run drill mode — logs without firing any real FCM push. */
  simulation: z.boolean().optional(),
});

router.post(
  '/notify-brigada',
  verifyAuth,
  rejectAgentIdentityOnEmergency,
  idempotencyKey(),
  validate(NotifyBrigadaSchema),
  async (req, res) => {
    const { projectId, emergencyType, message, simulation } = req.body as z.infer<
      typeof NotifyBrigadaSchema
    >;
    const callerUid = req.user!.uid;
    const callerEmail: string | null = req.user!.email ?? null;
    const db = getFirestore();

    try {
      await assertProjectMember(callerUid, projectId, db);
    } catch (err) {
      if (err instanceof ProjectMembershipError) {
        return res.status(err.httpStatus).json({ error: 'forbidden' });
      }
      logger.error('notify_brigada_membership_check_failed', {
        uid: callerUid,
        projectId,
        message: err instanceof Error ? err.message : String(err),
      });
      captureRouteError(err, 'emergency.notify_brigada.membership', { projectId });
      return res.status(500).json({
        error: 'notify_brigada_failed',
        details: process.env.NODE_ENV === 'production' ? undefined : err instanceof Error ? err.message : String(err),
      });
    }

    // P130-01: simulation / dry-run path — never fans out real FCM pushes.
    if (simulation === true) {
      logger.info('notify_brigada_simulation', {
        uid: callerUid,
        projectId,
        emergencyType,
      });
      return res.json({
        ok: true,
        simulated: true,
        delivered: false,
        notified: 0,
        failed: 0,
        message: 'simulacro — no se envió ningún push',
      });
    }

    // P130-01: real brigade fan-out requires supervisor/admin role (mirrors
    // `/delivery` resolution role check; worker-initiated `/sos` stays open).
    try {
      const tokenRole = req.user?.role as string | undefined;
      const isTokenAdmin = Boolean((req.user as { admin?: boolean } | undefined)?.admin);
      let hasSupervisorRole =
        isTokenAdmin || (typeof tokenRole === 'string' && SUPERVISOR_ROLES.has(tokenRole));
      if (!hasSupervisorRole) {
        const memberSnap = await db
          .collection('projects')
          .doc(projectId)
          .collection('members')
          .doc(callerUid)
          .get();
        const memberRole = memberSnap.exists
          ? (memberSnap.data() as { role?: string } | undefined)?.role
          : undefined;
        hasSupervisorRole =
          typeof memberRole === 'string' && SUPERVISOR_ROLES.has(memberRole);
      }
      if (!hasSupervisorRole) {
        logger.warn('notify_brigada_forbidden_role', {
          uid: callerUid,
          projectId,
          role: tokenRole ?? null,
        });
        return res.status(403).json({ error: 'forbidden' });
      }
    } catch (roleErr: any) {
      logger.error('notify_brigada_role_check_failed', {
        uid: callerUid,
        projectId,
        message: roleErr?.message,
      });
      return res.status(500).json({ error: 'notify_brigada_failed' });
    }

    try {
      const result = await tracedAsync(
        'emergency.notify_brigada.handler',
        { 'praeventio.uid': callerUid, 'praeventio.projectId': projectId, emergencyType },
        () => sendToProjectSupervisors(
          projectId,
          {
            title: `🚨 Emergencia: ${emergencyType}`,
            body: message ?? `Activación de brigada requerida en proyecto ${projectId}`,
            data: {
              projectId,
              emergencyType,
              timestamp: new Date().toISOString(),
            },
          },
          db,
          getMessaging(),
        ),
      );

      try {
        await db.collection('audit_logs').add({
          action: 'emergency.notify_brigada',
          module: 'emergency',
          details: {
            projectId,
            emergencyType,
            notified: result.notified,
            failed: result.failed,
          },
          userId: callerUid,
          userEmail: callerEmail,
          projectId,
          timestamp: FieldValue.serverTimestamp(),
          ip: req.ip ?? null,
          userAgent: req.header('user-agent') ?? null,
        });
      } catch (auditErr: any) {
        logger.error('notify_brigada_audit_write_failed', {
          uid: callerUid,
          projectId,
          emergencyType,
          message: auditErr?.message,
        });
        captureRouteError(auditErr, 'emergency.notify_brigada.audit', { projectId });
      }

      const delivered = result.notified > 0;
      if (!delivered) {
        logger.warn('notify_brigada_zero_reach', {
          projectId,
          emergencyType,
          notified: result.notified,
          failed: result.failed,
        });
      }
      return res.json({ ok: true, delivered, notified: result.notified, failed: result.failed });
    } catch (err: any) {
      logger.error('notify_brigada_failed', {
        uid: callerUid,
        projectId,
        emergencyType,
        message: err?.message,
      });
      return res.status(500).json({ error: 'notify_brigada_failed' });
    }
  },
);

const EmergencyDeliverySchema = z.object({
  clientEventId: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/),
  operation: z.enum(['checkin', 'triage', 'activation', 'resolution']),
  projectId: z.string().min(1).max(128),
  workerId: z.string().min(1).max(128).optional(),
  status: z.enum(['safe', 'danger']).optional(),
  triageLevel: z.enum(['verde', 'amarillo', 'rojo']).optional(),
  emergencyType: z.string().min(1).max(128).optional(),
  eventId: z.string().min(1).max(128).optional(),
  magnitude: z.number().finite().optional(),
  epicenter: z.string().max(500).optional(),
  location: z.object({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
  }).optional(),
  occurredAt: z.string().min(1).max(80),
});

type EmergencyDeliveryInput = z.infer<typeof EmergencyDeliverySchema>;

function deliveryWorkerName(req: Request): string {
  return (req.user?.name as string | undefined) ?? req.user?.email ?? req.user?.uid ?? 'Usuario';
}

async function deliverEmergencyFanout(
  projectId: string,
  input: EmergencyDeliveryInput,
  callerUid: string,
  callerName: string,
  db: FirebaseFirestore.Firestore,
): Promise<{ delivered: boolean; notified: number; failed: number; error?: string }> {
  try {
    const result = await sendToProjectSupervisors(
      projectId,
      {
        title: input.operation === 'triage' ? '⚠️ Triage recibido' : '🚨 Emergencia registrada',
        body:
          input.operation === 'triage'
            ? `Triage ${input.triageLevel ?? 'sin nivel'} de ${callerName}`
            : `Paquete ${input.operation} recibido en proyecto ${projectId}`,
        data: {
          projectId,
          clientEventId: input.clientEventId,
          operation: input.operation,
          uid: callerUid,
        },
      },
      db,
      getMessaging(),
    );
    return {
      delivered: result.notified > 0,
      notified: result.notified,
      failed: result.failed,
    };
  } catch (err: any) {
    logger.error('emergency_delivery_fanout_failed', {
      projectId,
      clientEventId: input.clientEventId,
      message: err?.message,
    });
    return {
      delivered: false,
      notified: 0,
      failed: 1,
      error: 'fanout_failed',
    };
  }
}

router.post(
  '/delivery',
  verifyAuth,
  rejectAgentIdentityOnEmergency,
  idempotencyKey(),
  validate(EmergencyDeliverySchema),
  async (req, res) => {
    const input = req.body as EmergencyDeliveryInput;
    const callerUid = req.user!.uid;
    const rawKey = req.header('Idempotency-Key');
    if (!rawKey) return res.status(400).json({ error: 'idempotency_key_required' });
    if (rawKey !== input.clientEventId) {
      return res.status(400).json({ error: 'idempotency_key_mismatch' });
    }

    const db = getFirestore();
    try {
      await assertProjectMember(callerUid, input.projectId, db);
    } catch (err) {
      if (err instanceof ProjectMembershipError) {
        return res.status(err.httpStatus).json({ error: 'forbidden' });
      }
      throw err;
    }

    if ((input.operation === 'checkin' || input.operation === 'triage') && input.workerId !== callerUid) {
      return res.status(403).json({ error: 'worker_binding' });
    }
    if (input.operation === 'checkin' && !input.status) {
      return res.status(400).json({ error: 'status_required' });
    }
    if (input.operation === 'triage' && (!input.status || !input.triageLevel)) {
      return res.status(400).json({ error: 'triage_required' });
    }
    if (input.operation === 'activation' && !input.emergencyType) {
      return res.status(400).json({ error: 'emergency_type_required' });
    }
    if (input.operation === 'resolution' && !input.eventId) {
      return res.status(400).json({ error: 'event_id_required' });
    }

    try {
      if (input.operation === 'checkin' || input.operation === 'triage') {
        const checkin = db
          .collection('projects')
          .doc(input.projectId)
          .collection('emergency_checkins')
          .doc(callerUid);
        await checkin.set(
          {
            projectId: input.projectId,
            workerId: callerUid,
            name: deliveryWorkerName(req),
            status: input.status,
            ...(input.triageLevel ? { triageLevel: input.triageLevel } : {}),
            ...(input.location ? { location: input.location } : {}),
            occurredAt: input.occurredAt,
            timestamp: FieldValue.serverTimestamp(),
            lastClientEventId: input.clientEventId,
          },
          { merge: true },
        );
      } else if (input.operation === 'activation') {
        const batch = db.batch();
        const projectRef = db.collection('projects').doc(input.projectId);
        batch.set(projectRef, { isEmergencyActive: true }, { merge: true });
        const eventRef = db
          .collection('projects')
          .doc(input.projectId)
          .collection('emergency_events')
          .doc(input.clientEventId);
        batch.set(eventRef, {
          clientEventId: input.clientEventId,
          type: input.emergencyType,
          magnitude: input.magnitude ?? null,
          epicenter: input.epicenter ?? null,
          status: 'active',
          active: true,
          triggeredBy: callerUid,
          triggeredByName: deliveryWorkerName(req),
          startedBy: deliveryWorkerName(req),
          occurredAt: input.occurredAt,
          startedAt: FieldValue.serverTimestamp(),
          createdAt: FieldValue.serverTimestamp(),
        });
        const chatRef = db
          .collection('projects')
          .doc(input.projectId)
          .collection('emergency_chat')
          .doc(`${input.clientEventId}-activation`);
        batch.set(chatRef, {
          clientEventId: input.clientEventId,
          text: `🚨 EMERGENCIA ACTIVADA: ${input.emergencyType}. Todos los trabajadores deben confirmar su estado de seguridad.`,
          sender: 'Sistema',
          senderRole: 'system',
          isSystem: true,
          createdAt: FieldValue.serverTimestamp(),
        });
        const workers = await db
          .collection('projects')
          .doc(input.projectId)
          .collection('workers')
          .get();
        for (const worker of workers.docs) {
          batch.set(
            db
              .collection('projects')
              .doc(input.projectId)
              .collection('emergency_safety')
              .doc(worker.id),
            {
              workerId: worker.id,
              status: 'unknown',
              confirmedAt: null,
              activationEventId: input.clientEventId,
            },
            { merge: true },
          );
          batch.set(
            db
              .collection('projects')
              .doc(input.projectId)
              .collection('emergency_checkins')
              .doc(worker.id),
            {
              projectId: input.projectId,
              workerId: worker.id,
              name: (worker.data().name as string | undefined) ?? 'Desconocido',
              status: 'unknown',
              activationEventId: input.clientEventId,
              timestamp: FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
        }
        await batch.commit();
      } else {
        const memberSnap = await db
          .collection('projects')
          .doc(input.projectId)
          .collection('members')
          .doc(callerUid)
          .get();
        const role =
          (req.user?.role as string | undefined) ??
          (memberSnap.data() as { role?: string } | undefined)?.role;
        if (!role || !SUPERVISOR_ROLES.has(role)) {
          return res.status(403).json({ error: 'supervisor_required' });
        }
        const batch = db.batch();
        const projectRef = db.collection('projects').doc(input.projectId);
        batch.set(projectRef, { isEmergencyActive: false }, { merge: true });
        batch.update(
          db
            .collection('projects')
            .doc(input.projectId)
            .collection('emergency_events')
            .doc(input.eventId!),
          {
            status: 'resolved',
            resolvedBy: callerUid,
            resolvedAt: FieldValue.serverTimestamp(),
          },
        );
        batch.set(
          db
            .collection('projects')
            .doc(input.projectId)
            .collection('emergency_chat')
            .doc(`${input.clientEventId}-resolution`),
          {
            clientEventId: input.clientEventId,
            text: '✅ Emergencia resuelta. Todos los sistemas vuelven a operación normal.',
            sender: 'Sistema',
            senderRole: 'system',
            isSystem: true,
            createdAt: FieldValue.serverTimestamp(),
          },
        );
        await batch.commit();
      }

      const fanout =
        input.operation === 'resolution'
          ? { delivered: true, notified: 0, failed: 0 }
          : await deliverEmergencyFanout(
              input.projectId,
              input,
              callerUid,
              deliveryWorkerName(req),
              db,
            );

      try {
        await db.collection('audit_logs').add({
          action: `emergency.${input.operation}`,
          module: 'emergency',
          details: {
            projectId: input.projectId,
            clientEventId: input.clientEventId,
            persisted: true,
            delivered: fanout.delivered,
            notified: fanout.notified,
            failed: fanout.failed,
          },
          userId: callerUid,
          userEmail: req.user?.email ?? null,
          projectId: input.projectId,
          timestamp: FieldValue.serverTimestamp(),
        });
      } catch (auditErr: any) {
        logger.error('emergency_delivery_audit_write_failed', {
          projectId: input.projectId,
          clientEventId: input.clientEventId,
          message: auditErr?.message,
        });
        captureRouteError(auditErr, 'emergency.delivery.audit', {
          projectId: input.projectId,
          operation: input.operation,
        });
      }

      return res.json({
        accepted: true,
        persisted: true,
        delivered: fanout.delivered,
        notified: fanout.notified,
        failed: fanout.failed,
        ...(fanout.error ? { fanoutError: fanout.error } : {}),
        serverEventId: input.clientEventId,
      });
    } catch (err: any) {
      logger.error('emergency_delivery_persist_failed', {
        uid: callerUid,
        projectId: input.projectId,
        clientEventId: input.clientEventId,
        operation: input.operation,
        message: err?.message,
      });
      captureRouteError(err, 'emergency.delivery', {
        projectId: input.projectId,
        operation: input.operation,
      });
      return res.status(503).json({ error: 'emergency_delivery_unavailable' });
    }
  },
);

const dispatchSummaryAuditSchema = z.object({
  projectId: z.string().min(1).max(200),
  eventType: z.enum([
    'manDown',
    'sos',
    'fall',
    'gas_alert',
    'evacuation',
    'cardiac',
    'other',
  ]),
  regionCode: z.string().length(2),
  includedMedicalFields: z.array(z.string().min(1).max(50)).max(20).default([]),
  summaryLength: z.number().int().min(1).max(20_000),
  generatedAt: z.string().datetime().optional(),
});

type DispatchSummaryAuditInput = z.infer<typeof dispatchSummaryAuditSchema>;

router.post(
  '/dispatch-summary',
  verifyAuth,
  rejectAgentIdentityOnEmergency,
  validate(dispatchSummaryAuditSchema),
  async (req, res) => {
    const input = req.body as DispatchSummaryAuditInput;
    const callerUid = req.user!.uid;
    const db = getFirestore();

    try {
      await assertProjectMember(callerUid, input.projectId, db);
    } catch (err) {
      if (err instanceof ProjectMembershipError) {
        return res.status(err.httpStatus).json({ error: 'forbidden' });
      }
      throw err;
    }

    const audited = await auditServerEvent(
      req,
      'medical_emergency_dispatch',
      'emergency',
      {
        eventType: input.eventType,
        regionCode: input.regionCode,
        includedMedicalFields: input.includedMedicalFields,
        summaryLength: input.summaryLength,
        generatedAt: input.generatedAt ?? null,
      },
      { projectId: input.projectId },
    );

    return res.json({ accepted: true, audited });
  },
);

// OLA 0 · V6-b: mount audited emergency writes sub-router under /api/emergency.
router.use(emergencyAuditedWritesRouter);

export default router;

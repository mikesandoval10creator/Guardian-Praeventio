// Praeventio Guard — OLA 0 · V6 (audited emergency writes).
//
// Dedicated Express sub-router consolidating emergency writes that previously
// bypassed the server and wrote directly from the browser to Firestore without
// `auditServerEvent`. Every endpoint enforces:
//   - rejectAgentHeaderOnEmergency (ADR-0021)
//   - emergencyWriteLimiter (express-rate-limit before auth/DB)
//   - verifyAuth + rejectAgentIdentityOnEmergency
//   - Zod schema validation
//   - assertProjectMember
//   - auditServerEvent (server-sourced audit_logs)

import { Router, type Request, type Response, type NextFunction } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { z } from 'zod';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { verifyAuth } from '../middleware/verifyAuth.js';
import { validate } from '../middleware/validate.js';
import { auditServerEvent } from '../middleware/auditLog.js';
import {
  assertProjectMember,
  ProjectMembershipError,
} from '../../services/auth/projectMembership.js';
import { logger } from '../../utils/logger.js';

const AGENT_BEARER_PREFIX_RE = /^Bearer\s+(?:agk_|pk_)/i;

function rejectAgentHeaderOnEmergency(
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

function rejectAgentIdentityOnEmergency(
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

export const emergencyWriteLimiterKey = (req: Request): string =>
  req.user?.uid || ipKeyGenerator(req.ip ?? '') || '__emergency_write_limiter_no_uid__';

export const emergencyWriteLimiter = rateLimit({
  windowMs: 60_000,
  max: 60,
  keyGenerator: emergencyWriteLimiterKey,
  skip: () => process.env.E2E_MODE === '1' && process.env.NODE_ENV !== 'production',
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'too_many_emergency_writes' },
});

const router = Router();
router.use(rejectAgentHeaderOnEmergency);

const emergencyMessageSchema = z.object({
  projectId: z.string().min(1).max(128),
  type: z.enum(['seismic_auto', 'broadcast', 'status']).default('seismic_auto'),
  magnitude: z.number().finite().min(0).max(12).optional(),
  place: z.string().min(1).max(200).optional(),
  source: z.string().min(1).max(100).default('useSeismicMonitor'),
  text: z.string().min(1).max(2000).optional(),
});

type EmergencyMessageInput = z.infer<typeof emergencyMessageSchema>;

router.post(
  '/messages',
  emergencyWriteLimiter,
  verifyAuth,
  rejectAgentIdentityOnEmergency,
  validate(emergencyMessageSchema),
  async (req, res) => {
    const input = req.body as EmergencyMessageInput;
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

    const docRef = await db
      .collection('projects')
      .doc(input.projectId)
      .collection('emergency_messages')
      .add({
        type: input.type,
        ...(input.magnitude !== undefined ? { magnitude: input.magnitude } : {}),
        ...(input.place ? { place: input.place } : {}),
        ...(input.text ? { text: input.text } : {}),
        source: input.source,
        triggeredBy: callerUid,
        triggeredAt: FieldValue.serverTimestamp(),
      });

    const audited = await auditServerEvent(
      req,
      'emergency_message_created',
      'emergency',
      {
        messageId: docRef.id,
        type: input.type,
        source: input.source,
        magnitude: input.magnitude ?? null,
      },
      { projectId: input.projectId },
    );

    return res.status(201).json({ id: docRef.id, audited });
  },
);

const emergencyChatSchema = z.object({
  projectId: z.string().min(1).max(128),
  text: z.string().trim().min(1).max(2000),
  sender: z.string().trim().min(1).max(160),
  senderRole: z.string().trim().min(1).max(80),
});

type EmergencyChatInput = z.infer<typeof emergencyChatSchema>;

router.post(
  '/chat',
  emergencyWriteLimiter,
  verifyAuth,
  rejectAgentIdentityOnEmergency,
  validate(emergencyChatSchema),
  async (req, res) => {
    const input = req.body as EmergencyChatInput;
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

    const docRef = await db
      .collection('projects')
      .doc(input.projectId)
      .collection('emergency_chat')
      .add({
        text: input.text,
        sender: input.sender,
        senderRole: input.senderRole,
        senderUid: callerUid,
        createdAt: FieldValue.serverTimestamp(),
      });

    const audited = await auditServerEvent(
      req,
      'emergency_chat_message_sent',
      'emergency',
      {
        messageId: docRef.id,
        senderRole: input.senderRole,
        textLength: input.text.length,
      },
      { projectId: input.projectId },
    );

    return res.status(201).json({ id: docRef.id, audited });
  },
);

const emergencySafetySchema = z.object({
  projectId: z.string().min(1).max(128),
  workerId: z.string().min(1).max(128),
  status: z.enum(['safe', 'danger']),
  activationEventId: z.string().min(1).max(128).optional(),
});

type EmergencySafetyInput = z.infer<typeof emergencySafetySchema>;

router.post(
  '/safety',
  emergencyWriteLimiter,
  verifyAuth,
  rejectAgentIdentityOnEmergency,
  validate(emergencySafetySchema),
  async (req, res) => {
    const input = req.body as EmergencySafetyInput;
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

    await db
      .collection('projects')
      .doc(input.projectId)
      .collection('emergency_safety')
      .doc(input.workerId)
      .set(
        {
          workerId: input.workerId,
          status: input.status,
          confirmedBy: callerUid,
          confirmedAt: FieldValue.serverTimestamp(),
          ...(input.activationEventId
            ? { activationEventId: input.activationEventId }
            : {}),
        },
        { merge: true },
      );

    const audited = await auditServerEvent(
      req,
      'emergency_worker_safety_marked',
      'emergency',
      {
        workerId: input.workerId,
        status: input.status,
        activationEventId: input.activationEventId ?? null,
      },
      { projectId: input.projectId },
    );

    return res.status(200).json({
      workerId: input.workerId,
      status: input.status,
      audited,
    });
  },
);

const emergencyPlanSchema = z.object({
  projectId: z.string().min(1).max(128),
  title: z.string().trim().min(1).max(240),
  content: z.string().min(1).max(100_000),
  status: z.enum(['active', 'draft', 'archived']).default('active'),
});

type EmergencyPlanInput = z.infer<typeof emergencyPlanSchema>;

router.post(
  '/plans',
  emergencyWriteLimiter,
  verifyAuth,
  rejectAgentIdentityOnEmergency,
  validate(emergencyPlanSchema),
  async (req, res) => {
    const input = req.body as EmergencyPlanInput;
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

    const docRef = await db
      .collection('projects')
      .doc(input.projectId)
      .collection('emergency_plans')
      .add({
        title: input.title,
        content: input.content,
        projectId: input.projectId,
        status: input.status,
        createdBy: callerUid,
        createdAt: FieldValue.serverTimestamp(),
      });

    const audited = await auditServerEvent(
      req,
      'emergency_plan_saved',
      'emergency',
      {
        planId: docRef.id,
        status: input.status,
        titleLength: input.title.length,
      },
      { projectId: input.projectId },
    );

    return res.status(201).json({ id: docRef.id, audited });
  },
);

const emergencyProtocolDocumentSchema = z.object({
  name: z.string().trim().min(1).max(240),
  category: z.string().trim().min(1).max(120),
  status: z.string().trim().min(1).max(60),
  uploadDate: z.string().min(1).max(64),
  uploadedBy: z.string().trim().min(1).max(160),
  content: z.unknown(),
  storagePath: z.string().min(1).max(512),
  isGenerated: z.boolean().default(true),
});

const emergencyProtocolSchema = z.object({
  projectId: z.string().min(1).max(128),
  title: z.string().trim().min(1).max(240),
  category: z.string().trim().min(1).max(120).default('Generado por IA'),
  lastReview: z.string().min(1).max(40),
  status: z.enum(['active', 'draft', 'archived']).default('active'),
  documentId: z.string().min(1).max(128).optional(),
  document: emergencyProtocolDocumentSchema.optional(),
});

type EmergencyProtocolInput = z.infer<typeof emergencyProtocolSchema>;

router.post(
  '/protocols',
  emergencyWriteLimiter,
  verifyAuth,
  rejectAgentIdentityOnEmergency,
  validate(emergencyProtocolSchema),
  async (req, res) => {
    const input = req.body as EmergencyProtocolInput;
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

    let documentId = input.documentId ?? null;
    if (input.document) {
      const docRef = await db
        .collection('projects')
        .doc(input.projectId)
        .collection('documents')
        .add({
          name: input.document.name,
          category: input.document.category,
          status: input.document.status,
          uploadDate: input.document.uploadDate,
          uploadedBy: input.document.uploadedBy,
          projectId: input.projectId,
          content: input.document.content,
          storagePath: input.document.storagePath,
          isGenerated: input.document.isGenerated,
          createdBy: callerUid,
          createdAt: FieldValue.serverTimestamp(),
        });
      documentId = docRef.id;
    }

    const protocolRef = await db
      .collection('projects')
      .doc(input.projectId)
      .collection('emergency_protocols')
      .add({
        title: input.title,
        category: input.category,
        lastReview: input.lastReview,
        status: input.status,
        ...(documentId ? { documentId } : {}),
        projectId: input.projectId,
        createdBy: callerUid,
        createdAt: FieldValue.serverTimestamp(),
      });

    const audited = await auditServerEvent(
      req,
      'emergency_protocol_saved',
      'emergency',
      {
        protocolId: protocolRef.id,
        documentId,
        category: input.category,
        status: input.status,
      },
      { projectId: input.projectId },
    );

    return res.status(201).json({
      id: protocolRef.id,
      documentId,
      audited,
    });
  },
);

const brigadeAssignmentSchema = z.object({
  projectId: z.string().min(1).max(128),
  roleKey: z.enum(['jefe', 'incendio', 'evacuacion', 'auxilios']),
  responsable: z.string().max(160),
});

type BrigadeAssignmentInput = z.infer<typeof brigadeAssignmentSchema>;

router.post(
  '/brigade-assignments',
  emergencyWriteLimiter,
  verifyAuth,
  rejectAgentIdentityOnEmergency,
  validate(brigadeAssignmentSchema),
  async (req, res) => {
    const input = req.body as BrigadeAssignmentInput;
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

    await db
      .collection('projects')
      .doc(input.projectId)
      .collection('brigade_config')
      .doc('assignments')
      .set(
        {
          [input.roleKey]: input.responsable,
          updatedBy: callerUid,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );

    const audited = await auditServerEvent(
      req,
      'emergency_brigade_assignment_updated',
      'emergency',
      {
        roleKey: input.roleKey,
        assigned: input.responsable.trim().length > 0,
      },
      { projectId: input.projectId },
    );

    return res.status(200).json({
      roleKey: input.roleKey,
      responsable: input.responsable,
      audited,
    });
  },
);

export default router;

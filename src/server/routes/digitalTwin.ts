// Praeventio Guard — ADR 0011 Digital Twin Triple-Gate Server Enforcement.
//
// Mounts the previously orphaned `verifyTwinStepUp` middleware behind a real
// Express router with the full 3-gate server chain:
//   Gate 1 (Auth)       — `verifyAuth`
//   Gate 1.5 (Project)  — `assertProjectMember`
//   Gate 3 (Step-Up)    — `verifyTwinStepUp` (X-Twin-Step-Up JWT HS256)
//
// Audit trail (zero PII in `details` — projectId/gateUsed/reason only):
//   - `twin.access.granted` after all 3 gates pass.
//   - `twin.access.expired` when `verifyTwinStepUp` rejects an expired/stale token.
//
// Scope note: `siteGeometryStore` currently lives client-side (no server-readable
// polygons collection exists yet), so `/polygons/:projectId` and `/access/:projectId`
// enforce the triple-gate + audit and return `{ granted: true, ... }`.
// The step-up JWT issuer (`POST /api/twin/stepup`) is tracked as a separate residual.

import { Router, type Request, type Response, type NextFunction, type RequestHandler } from 'express';
import { getFirestore } from 'firebase-admin/firestore';
import { verifyAuth } from '../middleware/verifyAuth.js';
import {
  verifyTwinStepUp,
  type VerifyTwinStepUpOptions,
} from '../middleware/verifyTwinStepUp.js';
import { auditServerEvent } from '../middleware/auditLog.js';
import {
  assertProjectMember,
  ProjectMembershipError,
} from '../../services/auth/projectMembership.js';
import { scalarRouteParams } from '../http/scalarRouteParams.js';
import { logger } from '../../utils/logger.js';
import { captureRouteError } from '../middleware/captureRouteError.js';

const EXPIRED_STEPUP_ERRORS = new Set(['twin_stepup_expired', 'twin_stepup_stale']);

/**
 * Wraps the canonical `verifyTwinStepUp` middleware so that:
 *   1. Step-up rejections return HTTP 403 (distinguishing auth 401 from
 *      missing/expired/invalid step-up 403 per ADR 0011).
 *   2. Expired/stale step-up tokens emit a PII-free `twin.access.expired` audit row.
 */
function enforceTwinStepUpWithAudit(
  stepUpOpts?: VerifyTwinStepUpOptions,
): RequestHandler {
  const baseMiddleware = verifyTwinStepUp(stepUpOpts);

  return (req: Request, res: Response, next: NextFunction) => {
    const { projectId } = scalarRouteParams(req.params);
    let interceptedStatus: number | null = null;
    const origStatus = res.status.bind(res);
    const origJson = res.json.bind(res);

    const restore = () => {
      res.status = origStatus;
      res.json = origJson;
    };

    res.status = ((code: number) => {
      interceptedStatus = code;
      return res;
    }) as Response['status'];

    res.json = ((body: unknown) => {
      restore();
      const errCode =
        body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
          ? (body as { error: string }).error
          : null;
      const finalStatus = interceptedStatus === 401 ? 403 : (interceptedStatus ?? 403);

      if (errCode && EXPIRED_STEPUP_ERRORS.has(errCode)) {
        void auditServerEvent(
          req,
          'twin.access.expired',
          'digital_twin',
          {
            projectId: projectId ?? null,
            gateUsed: 'biometric',
            reason: errCode,
          },
          { projectId: projectId ?? null },
        );
      }

      return origStatus(finalStatus).json(body);
    }) as Response['json'];

    return baseMiddleware(req, res, (err?: unknown) => {
      restore();
      next(err);
    });
  };
}

async function assertMemberMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const callerUid = req.user?.uid;
  const { projectId } = scalarRouteParams(req.params);
  if (!callerUid) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  if (!projectId) {
    return res.status(400).json({ error: 'missing_project_id' });
  }
  try {
    await assertProjectMember(callerUid, projectId, getFirestore());
    return next();
  } catch (err) {
    if (err instanceof ProjectMembershipError) {
      return res.status(err.httpStatus).json({ error: 'forbidden' });
    }
    logger.error('digitalTwin.membership_check_failed', {
      projectId,
      message: err instanceof Error ? err.message : String(err),
    });
    captureRouteError(err, 'digitalTwin.membership', { projectId });
    return res.status(500).json({ error: 'internal_error' });
  }
}

export function createDigitalTwinRouter(
  stepUpOpts?: VerifyTwinStepUpOptions,
): Router {
  const router = Router();
  const stepUpGate = enforceTwinStepUpWithAudit(stepUpOpts);

  router.get(
    '/access/:projectId',
    verifyAuth,
    assertMemberMiddleware,
    stepUpGate,
    async (req, res) => {
      const { projectId } = scalarRouteParams(req.params);
      await auditServerEvent(
        req,
        'twin.access.granted',
        'digital_twin',
        {
          projectId,
          gateUsed: 'biometric',
          endpoint: 'access',
        },
        { projectId },
      );
      return res.status(200).json({
        granted: true,
        projectId,
        gateUsed: 'biometric',
      });
    },
  );

  router.get(
    '/polygons/:projectId',
    verifyAuth,
    assertMemberMiddleware,
    stepUpGate,
    async (req, res) => {
      const { projectId } = scalarRouteParams(req.params);
      await auditServerEvent(
        req,
        'twin.access.granted',
        'digital_twin',
        {
          projectId,
          gateUsed: 'biometric',
          endpoint: 'polygons',
        },
        { projectId },
      );
      return res.status(200).json({
        granted: true,
        projectId,
        gateUsed: 'biometric',
        polygons: [],
      });
    },
  );

  return router;
}

export const digitalTwinRouter = createDigitalTwinRouter();
export default digitalTwinRouter;

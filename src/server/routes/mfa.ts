// Praeventio Guard — Server-authoritative TOTP MFA router (RFC 6238).
//
// Ticket 39baa66d-73fe-819d-b184-c20e9a45cfbb: replaces client-only localStorage/
// IndexedDB TOTP enrollment with server-owned encrypted state and Firebase custom
// claims (`mfaEnrolled: true`, `mfaAt: <ms>`), enforced per-request by `verifyAuth`.
//
// Mounted under `/api/account/mfa` from `src/server/routes/account.ts`:
//   • GET  /api/account/mfa/status
//   • POST /api/account/mfa/enroll/start
//   • POST /api/account/mfa/enroll/confirm
//   • POST /api/account/mfa/verify
//   • POST /api/account/mfa/disable
//
// Storage: `mfa_enrollments/{uid}` (server-only; covered by default-deny at
// `firestore.rules:17`). TOTP secrets are ALWAYS encrypted at rest via
// `envelopeEncrypt` (AES-256-GCM + KMS-wrapped DEK); recovery codes are stored
// exclusively as SHA-256 hex digests and consumed atomically (single-use).

import { Router } from 'express';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { getFirestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';

import { verifyAuth } from '../middleware/verifyAuth.js';
import { webauthnVerifyLimiter } from '../middleware/limiters.js';
import { auditServerEvent } from '../middleware/auditLog.js';
import { captureRouteError } from '../middleware/captureRouteError.js';
import { logger } from '../../utils/logger.js';
import {
  base32Decode,
  buildProvisioningUri,
  generateRecoveryCodes,
  generateSecret,
  verifyTotp,
} from '../../services/auth/totp.js';
import {
  envelopeDecrypt,
  envelopeEncrypt,
  isEnvelopeCiphertext,
  type EnvelopeCiphertext,
} from '../../services/security/kmsEnvelope.js';
import { getKmsAdapter } from '../../services/security/kmsAdapter.js';

export const MFA_ENROLLMENTS_COLLECTION = 'mfa_enrollments';
export const MFA_DRAFT_TTL_MS = 10 * 60 * 1000; // 10 minutes

interface StoredMfaEnrollment {
  status: 'pending' | 'enrolled';
  encryptedSecret: EnvelopeCiphertext;
  recoveryCodeHashes: string[];
  consumedRecoveryHashes: string[];
  expiresAt: number | null;
  enrolledAtIso: string | null;
  updatedAt: number;
}

function hashRecoveryCode(code: string): string {
  const normalized = code.toUpperCase().replace(/-/g, '').trim();
  return bytesToHex(sha256(new TextEncoder().encode(normalized)));
}

/**
 * Merge MFA claims into the user's Firebase Auth custom claims while preserving
 * all existing claims (`tenantId`, `role`, `tenants`, etc. — M-1 invariant).
 */
async function mergeUserClaims(
  uid: string,
  patch: Record<string, unknown>,
  removeKeys: readonly string[] = [],
): Promise<void> {
  const auth = getAuth();
  let existingClaims: Record<string, unknown> = {};
  try {
    const userRecord = await auth.getUser(uid);
    if (userRecord?.customClaims && typeof userRecord.customClaims === 'object') {
      existingClaims = { ...(userRecord.customClaims as Record<string, unknown>) };
    }
  } catch {
    // User lookup may fail in minimal test harnesses; proceed with empty base.
  }
  for (const key of removeKeys) {
    delete existingClaims[key];
  }
  await auth.setCustomUserClaims(uid, {
    ...existingClaims,
    ...patch,
  });
}

export const mfaRouter = Router();

// GET /api/account/mfa/status — returns non-sensitive enrollment metadata.
mfaRouter.get('/status', verifyAuth, async (req, res) => {
  const uid = req.user!.uid;
  try {
    const snap = await getFirestore().collection(MFA_ENROLLMENTS_COLLECTION).doc(uid).get();
    if (!snap.exists) {
      return res.json({
        enrolled: false,
        enrolledAtIso: null,
        recoveryCodesRemaining: 0,
        recoveryCodesTotal: 0,
      });
    }
    const data = snap.data() as Partial<StoredMfaEnrollment> | undefined;
    if (!data || data.status !== 'enrolled') {
      return res.json({
        enrolled: false,
        enrolledAtIso: null,
        recoveryCodesRemaining: 0,
        recoveryCodesTotal: 0,
      });
    }
    const total = Array.isArray(data.recoveryCodeHashes) ? data.recoveryCodeHashes.length : 0;
    const consumed = Array.isArray(data.consumedRecoveryHashes)
      ? data.consumedRecoveryHashes.length
      : 0;
    return res.json({
      enrolled: true,
      enrolledAtIso: typeof data.enrolledAtIso === 'string' ? data.enrolledAtIso : null,
      recoveryCodesRemaining: Math.max(0, total - consumed),
      recoveryCodesTotal: total,
    });
  } catch (err) {
    logger.error('mfa_status_failed', err as Error, { uid });
    captureRouteError(err, 'mfa.status', { uid });
    return res.status(500).json({ error: 'mfa_status_failed' });
  }
});

// POST /api/account/mfa/enroll/start — generate secret + recovery codes, store
// encrypted pending draft, return plaintext secret & recovery codes ONCE.
mfaRouter.post('/enroll/start', verifyAuth, webauthnVerifyLimiter, async (req, res) => {
  const uid = req.user!.uid;
  const accountName = req.user?.email ?? uid;
  try {
    const db = getFirestore();
    const docRef = db.collection(MFA_ENROLLMENTS_COLLECTION).doc(uid);
    const existing = await docRef.get();
    if (existing.exists && (existing.data() as Partial<StoredMfaEnrollment>)?.status === 'enrolled') {
      return res.status(409).json({ error: 'mfa_already_enrolled' });
    }

    const { base32 } = generateSecret();
    const provisioningUri = buildProvisioningUri({
      accountName,
      issuer: 'Praeventio',
      secretBase32: base32,
    });
    const recoveryCodesPlaintext = generateRecoveryCodes(10);
    const recoveryCodeHashes = recoveryCodesPlaintext.map(hashRecoveryCode);

    const encryptedSecret = await envelopeEncrypt(base32, getKmsAdapter());
    const nowMs = Date.now();
    const expiresAt = nowMs + MFA_DRAFT_TTL_MS;

    const record: StoredMfaEnrollment = {
      status: 'pending',
      encryptedSecret,
      recoveryCodeHashes,
      consumedRecoveryHashes: [],
      expiresAt,
      enrolledAtIso: null,
      updatedAt: nowMs,
    };
    await docRef.set(record);

    await auditServerEvent(req, 'account.mfa_enrollment_started', 'account', { uid });

    return res.status(200).json({
      provisioningUri,
      secretBase32: base32,
      recoveryCodesPlaintext,
      expiresAtIso: new Date(expiresAt).toISOString(),
    });
  } catch (err) {
    logger.error('mfa_enroll_start_failed', err as Error, { uid });
    captureRouteError(err, 'mfa.enroll_start', { uid });
    return res.status(500).json({ error: 'mfa_enroll_start_failed' });
  }
});

// POST /api/account/mfa/enroll/confirm — verify 6-digit TOTP against pending
// encrypted secret, activate enrollment, and set `mfaEnrolled: true` + `mfaAt`.
mfaRouter.post('/enroll/confirm', verifyAuth, webauthnVerifyLimiter, async (req, res) => {
  const uid = req.user!.uid;
  const rawCode = (req.body as { code?: unknown } | undefined)?.code;
  if (typeof rawCode !== 'string' || !/^\d{6}$/.test(rawCode.trim())) {
    return res.status(400).json({ error: 'mfa_invalid_code' });
  }
  const code = rawCode.trim();

  try {
    const db = getFirestore();
    const docRef = db.collection(MFA_ENROLLMENTS_COLLECTION).doc(uid);
    const snap = await docRef.get();
    if (!snap.exists) {
      return res.status(400).json({ error: 'mfa_no_pending_enrollment' });
    }
    const data = snap.data() as Partial<StoredMfaEnrollment> | undefined;
    if (!data || data.status !== 'pending' || !isEnvelopeCiphertext(data.encryptedSecret)) {
      return res.status(400).json({ error: 'mfa_no_pending_enrollment' });
    }
    const nowMs = Date.now();
    if (typeof data.expiresAt !== 'number' || data.expiresAt <= nowMs) {
      return res.status(400).json({ error: 'mfa_enrollment_expired' });
    }

    const secretBase32 = await envelopeDecrypt(data.encryptedSecret, getKmsAdapter());
    const matchedStep = verifyTotp(base32Decode(secretBase32), code, {
      nowSec: Math.floor(nowMs / 1000),
      windowSteps: 1,
    });
    if (matchedStep === null) {
      return res.status(400).json({ error: 'mfa_invalid_code' });
    }

    const enrolledAtIso = new Date(nowMs).toISOString();
    await docRef.update({
      status: 'enrolled',
      expiresAt: null,
      enrolledAtIso,
      updatedAt: nowMs,
    });

    await mergeUserClaims(uid, {
      mfaEnrolled: true,
      mfaAt: nowMs,
    });

    try {
      await auditServerEvent(req, 'account.mfa_enrolled', 'account', { uid });
    } catch {
      /* audit must never block enrollment */
    }

    const total = Array.isArray(data.recoveryCodeHashes) ? data.recoveryCodeHashes.length : 0;
    return res.status(200).json({
      ok: true,
      enrolledAtIso,
      recoveryCodesRemaining: total,
      recoveryCodesTotal: total,
    });
  } catch (err) {
    logger.error('mfa_enroll_confirm_failed', err as Error, { uid });
    captureRouteError(err, 'mfa.enroll_confirm', { uid });
    return res.status(500).json({ error: 'mfa_enroll_confirm_failed' });
  }
});

// POST /api/account/mfa/verify — validate TOTP `{ code }` or single-use
// `{ recoveryCode }`, stamping `mfaAt: Date.now()` in Firebase custom claims.
mfaRouter.post('/verify', verifyAuth, webauthnVerifyLimiter, async (req, res) => {
  const uid = req.user!.uid;
  const body = (req.body ?? {}) as { code?: unknown; recoveryCode?: unknown };
  const rawCode = typeof body.code === 'string' ? body.code.trim() : '';
  const rawRecovery = typeof body.recoveryCode === 'string' ? body.recoveryCode.trim() : '';

  if (!rawCode && !rawRecovery) {
    return res.status(400).json({ error: 'mfa_code_required' });
  }

  try {
    const db = getFirestore();
    const docRef = db.collection(MFA_ENROLLMENTS_COLLECTION).doc(uid);
    const nowMs = Date.now();

    if (rawRecovery) {
      const recoveryHash = hashRecoveryCode(rawRecovery);
      const consumedOk = await db.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        if (!snap.exists) return false;
        const data = snap.data() as Partial<StoredMfaEnrollment> | undefined;
        if (!data || data.status !== 'enrolled') return false;
        const hashes = Array.isArray(data.recoveryCodeHashes) ? data.recoveryCodeHashes : [];
        const consumed = Array.isArray(data.consumedRecoveryHashes)
          ? data.consumedRecoveryHashes
          : [];
        if (!hashes.includes(recoveryHash) || consumed.includes(recoveryHash)) {
          return false;
        }
        tx.update(docRef, {
          consumedRecoveryHashes: [...consumed, recoveryHash],
          updatedAt: nowMs,
        });
        return true;
      });

      if (!consumedOk) {
        return res.status(401).json({ error: 'mfa_invalid_recovery_code' });
      }

      await mergeUserClaims(uid, { mfaEnrolled: true, mfaAt: nowMs });
      try {
        await auditServerEvent(req, 'account.mfa_verified', 'account', {
          uid,
          method: 'recovery_code',
        });
      } catch {
        /* non-blocking audit */
      }
      return res.status(200).json({ ok: true, mfaAt: nowMs });
    }

    // TOTP 6-digit code path
    if (!/^\d{6}$/.test(rawCode)) {
      return res.status(401).json({ error: 'mfa_invalid_code' });
    }
    const snap = await docRef.get();
    if (!snap.exists) {
      return res.status(401).json({ error: 'mfa_not_enrolled' });
    }
    const data = snap.data() as Partial<StoredMfaEnrollment> | undefined;
    if (!data || data.status !== 'enrolled' || !isEnvelopeCiphertext(data.encryptedSecret)) {
      return res.status(401).json({ error: 'mfa_not_enrolled' });
    }

    const secretBase32 = await envelopeDecrypt(data.encryptedSecret, getKmsAdapter());
    const matchedStep = verifyTotp(base32Decode(secretBase32), rawCode, {
      nowSec: Math.floor(nowMs / 1000),
      windowSteps: 1,
    });
    if (matchedStep === null) {
      return res.status(401).json({ error: 'mfa_invalid_code' });
    }

    await mergeUserClaims(uid, { mfaEnrolled: true, mfaAt: nowMs });
    try {
      await auditServerEvent(req, 'account.mfa_verified', 'account', { uid, method: 'totp' });
    } catch {
      /* non-blocking audit */
    }
    return res.status(200).json({ ok: true, mfaAt: nowMs });
  } catch (err) {
    logger.error('mfa_verify_failed', err as Error, { uid });
    captureRouteError(err, 'mfa.verify', { uid });
    return res.status(500).json({ error: 'mfa_verify_failed' });
  }
});

// POST /api/account/mfa/disable — requires a valid 6-digit TOTP code before
// removing the encrypted enrollment and clearing `mfaEnrolled` / `mfaAt`.
mfaRouter.post('/disable', verifyAuth, webauthnVerifyLimiter, async (req, res) => {
  const uid = req.user!.uid;
  const rawCode = (req.body as { code?: unknown } | undefined)?.code;
  if (typeof rawCode !== 'string' || !/^\d{6}$/.test(rawCode.trim())) {
    return res.status(400).json({ error: 'mfa_invalid_code' });
  }
  const code = rawCode.trim();

  try {
    const db = getFirestore();
    const docRef = db.collection(MFA_ENROLLMENTS_COLLECTION).doc(uid);
    const snap = await docRef.get();
    if (!snap.exists) {
      return res.status(400).json({ error: 'mfa_not_enrolled' });
    }
    const data = snap.data() as Partial<StoredMfaEnrollment> | undefined;
    if (!data || data.status !== 'enrolled' || !isEnvelopeCiphertext(data.encryptedSecret)) {
      return res.status(400).json({ error: 'mfa_not_enrolled' });
    }

    const secretBase32 = await envelopeDecrypt(data.encryptedSecret, getKmsAdapter());
    const matchedStep = verifyTotp(base32Decode(secretBase32), code, {
      nowSec: Math.floor(Date.now() / 1000),
      windowSteps: 1,
    });
    if (matchedStep === null) {
      return res.status(401).json({ error: 'mfa_invalid_code' });
    }

    await docRef.delete();
    await mergeUserClaims(uid, { mfaEnrolled: false }, ['mfaAt']);

    try {
      await auditServerEvent(req, 'account.mfa_disabled', 'account', { uid });
    } catch {
      /* non-blocking audit */
    }
    return res.status(200).json({ ok: true });
  } catch (err) {
    logger.error('mfa_disable_failed', err as Error, { uid });
    captureRouteError(err, 'mfa.disable', { uid });
    return res.status(500).json({ error: 'mfa_disable_failed' });
  }
});

export default mfaRouter;

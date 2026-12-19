// Praeventio Guard — account self-service: cascarón soft-delete (block 3a).
//
// POST /api/account/anonymize — the IRREVERSIBLE "cascarón" de-identification,
// 2FA-gated by a fresh WebAuthn assertion (the huella = universal signature,
// per the product directive). Because this scrubs ALL of the caller's PII to an
// anonymous shell and DISABLES the account with no undo, it demands a
// cryptographic re-authentication BEFORE any destructive work — exactly the
// canonical verifier the SUSESO / DTE / SiteBook / DS76 signing paths use.
//
// Flow (fail-closed at every step):
//   1. verifyAuth → uid from the verified token (we anonymize ONLY the caller).
//   2. Verify the WebAuthn assertion via `verifyWebAuthnAssertion` (single-use
//      challenge consume + COSE-pubkey signature + origin/RPID binding +
//      monotonic counter). On any failure → 401, audited, NO scrub.
//   3. Export-before-delete (Ley 21.719 portability): snapshot users/{uid},
//      canonical-serialize, SHA-256 checksum. Returned to the client for
//      download + recorded as the immutable proof.
//   4. Audit `account.anonymization_initiated` BEFORE the scrub (intent
//      survives a mid-scrub failure).
//   5. `anonymizeUser(...)` — the irreversible scrub (auth + Firestore + posts).
//   6. Audit `account.anonymization_completed`.
//
// Identity ALWAYS from the token; nothing here trusts a client-supplied uid.

import { Router } from 'express';
import crypto from 'node:crypto';

import { verifyAuth } from '../middleware/verifyAuth.js';
import { webauthnVerifyLimiter } from '../middleware/limiters.js';
import { auditServerEvent } from '../middleware/auditLog.js';
import { getWebauthnRpId, getWebauthnExpectedOrigin } from '../auth/rpId.js';
import { logger } from '../../utils/logger.js';
import { captureRouteError } from '../middleware/captureRouteError.js';
import { anonymizeUser } from '../services/anonymizeUser.js';
import { mfaRouter } from './mfa.js';

import { getFirestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';

export const accountRouter = Router();

// Server-authoritative TOTP MFA sub-router (`/api/account/mfa/*`).
accountRouter.use('/mfa', mfaRouter);

/** Deterministic JSON (recursively sorted keys) so the export checksum is stable. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.keys(v as Record<string, unknown>)
          .sort()
          .reduce<Record<string, unknown>>((acc, k) => {
            acc[k] = (v as Record<string, unknown>)[k];
            return acc;
          }, {})
      : v,
  );
}

/**
 * Field names whose values must NEVER appear in a Ley 21.719 portability
 * export. Matched by case-insensitive suffix against any key in the
 * users/{uid} document, at any depth.
 *
 * Why suffix-match and not exact? Production has multiple schemas in
 * flight (snake_case + camelCase) and downstream integrations may add
 * fields like `stripeCustomerId`, `legacyApiKey`, etc. A suffix list
 * catches the foreseeable variants without coupling the export
 * redactor to a specific schema version.
 *
 * [Hy3-audit] Resolves [Audit-2026-08-31] Account anonymization —
 * exporta y conserva credenciales en users/{uid}. The list is
 * deliberately broad: anything that looks like a JWT-shaped string,
 * a vendor API key, or a stored payment instrument is a credential
 * leak waiting to happen if it ends up in the downloaded archive.
 */
const EXPORT_CREDENTIAL_FIELD_SUFFIXES: readonly string[] = [
  // FCM / push tokens (single-string + array-of-strings variants).
  'fcmToken',
  'fcmTokens',
  'pushToken',
  'pushTokens',
  'apnsToken',
  'apnsTokens',
  // IAP / billing tokens. Covered at any depth (subscription.*,
  // subscription.iap.*, billing.iap.*).
  'purchaseToken',
  'refreshToken',
  'subscriptionId', // Safe to expose in some contexts, but IAP verifiers
                   // accept it as proof — strip defensively.
  'stripeCustomerId',
  'paypalCustomerId',
  // App Store / Play Store receipts (binary blobs that the
  // vendor SDK treats as proof of subscription ownership).
  'appleReceipt',
  'googlePlayReceipt',
  'appStoreReceipt',
  'playStoreReceipt',
  // Generic API keys.
  'apiKey',
  'api_key',
  'secret',
  'token',
  'privateKey',
];

/**
 * Recursively strip every field whose name matches one of
 * EXPORT_CREDENTIAL_FIELD_SUFFIXES (case-insensitive). Returns a NEW
 * object — the input is not mutated. Arrays are walked and their
 * element objects redacted; primitive array elements (e.g. an array of
 * push tokens as strings) are passed through; an array of objects is
 * mapped element-by-element. Whitelist-FAIL-CLOSED semantics: unknown
 * keys are kept, but any field that *looks* like a credential is
 * stripped before the export reaches the wire.
 */
export function redactCredentials(
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (matchesCredentialSuffix(k)) continue;
    out[k] = redactValue(v);
  }
  return out;
}

function matchesCredentialSuffix(key: string): boolean {
  const lower = key.toLowerCase();
  return EXPORT_CREDENTIAL_FIELD_SUFFIXES.some((suffix) =>
    lower.endsWith(suffix.toLowerCase()),
  );
}

function redactValue(v: unknown): unknown {
  if (v === null || v === undefined) return v;
  if (Array.isArray(v)) {
    return v.map((item) =>
      item && typeof item === 'object' && !Array.isArray(item)
        ? redactCredentials(item as Record<string, unknown>)
        : item,
    );
  }
  if (typeof v === 'object') {
    return redactCredentials(v as Record<string, unknown>);
  }
  return v;
}

function internalError(err: unknown): string {
  return process.env.NODE_ENV === 'production'
    ? 'Internal server error'
    : err instanceof Error
      ? err.message
      : String(err);
}

// POST /api/account/anonymize — 2FA-gated irreversible cascarón soft-delete.
accountRouter.post('/anonymize', verifyAuth, webauthnVerifyLimiter, async (req, res) => {
  const uid = req.user!.uid;
  const biometric = (req.body as { biometric?: Record<string, unknown> } | undefined)?.biometric;
  if (!biometric || typeof biometric !== 'object') {
    return res.status(400).json({ error: 'biometric assertion is required' });
  }

  // ── 1. 2FA: verify the WebAuthn assertion BEFORE any destructive work ──────
  try {
    const { verifyWebAuthnAssertion } = await import('../auth/webauthnAssertion.js');
    const { buildWebAuthnDb, buildWebAuthnCredentialsDb } = await import('./curriculum.js');
    const verdict = await verifyWebAuthnAssertion({
      uid,
      credentialId: String(biometric.credentialId ?? ''),
      rawId: String(biometric.rawId ?? ''),
      clientDataJSON: String(biometric.clientDataJSON ?? ''),
      authenticatorData: String(biometric.authenticatorData ?? ''),
      signature: String(biometric.signature ?? ''),
      clientExtensionResults: (biometric.clientExtensionResults ?? {}) as Record<string, unknown>,
      type: String(biometric.type ?? ''),
      challengeId: String(biometric.challengeId ?? ''),
      expectedOrigin: getWebauthnExpectedOrigin(),
      expectedRpId: getWebauthnRpId(),
      challengesDb: buildWebAuthnDb(),
      credentialsDb: buildWebAuthnCredentialsDb(),
      // [Hy3-audit] Resolves [Audit-2026-08-31] WebAuthn generic
      // challenge — no se liga a propósito/acción de alto impacto.
      // Reject every challenge whose stored metadata is missing or
      // whose purpose is not 'account_anonymize'. This closes the
      // clickjacking path where an attacker tricks the user into
      // approving a benign challenge (e.g. one issued for a future
      // login) and replays the signed assertion against /anonymize.
      // The validator is fail-closed: undefined metadata or any
      // purpose other than 'account_anonymize' → 401, no info leak
      // about WHY (the response stays at the generic
      // `webauthn_verification_failed` so the attacker cannot probe
      // valid purposes).
      challengeMetadataValidator: (metadata: unknown): boolean => {
        if (!metadata || typeof metadata !== 'object') return false;
        const candidate = metadata as Record<string, unknown>;
        return candidate.purpose === 'account_anonymize';
      },
    });
    if (!verdict.verified) {
      logger.warn('account.anonymize webauthn verification failed', { uid, reason: verdict.reason });
      // Audit the rejected attempt (Regla #14: awaited, non-throwing). Only the
      // public credentialId + typed reason — never the assertion bytes.
      try {
        await auditServerEvent(req, 'account.anonymize_2fa_failed', 'account', {
          reason: verdict.reason ?? 'signature_invalid',
        });
      } catch (auditErr) {
        logger.error('audit_event_failed', auditErr as Error, { action: 'account.anonymize_2fa_failed' });
        captureRouteError(auditErr, 'account.anonymize.audit_2fa_failed', { uid });
      }
      return res.status(401).json({ error: 'webauthn_verification_failed', reason: verdict.reason });
    }
  } catch (verifyErr) {
    logger.error('account.anonymize webauthn verify threw', verifyErr as Error, { uid });
    captureRouteError(verifyErr, 'account.anonymize.webauthn', { uid });
    return res.status(401).json({ error: 'webauthn_verification_failed' });
  }

  const db = getFirestore();

  // ── 2. Export-before-delete (Ley 21.719 portability) + checksum proof ──────
  let dataExport: string;
  let dataExportChecksum: string;
  try {
    const snap = await db.collection('users').doc(uid).get();
    const rawUser = snap.exists ? snap.data() ?? {} : {};
    const exportObj = {
      schemaVersion: '1.0.0',
      uid,
      exportedAt: new Date().toISOString(),
      // [Hy3-audit] Resolves [Audit-2026-08-31] Account anonymization
      // — exporta y conserva credenciales en users/{uid}. The legacy
      // export inlined the entire users/{uid} document, including
      // bearer credentials (FCM push tokens, billing purchase
      // tokens, API keys, custom fields that downstream integrations
      // may have written). A portability export that ships a JWT
      // is a credential leak on its own. Strip every credential-
      // shaped field recursively — both at the top level and at any
      // arbitrary depth (subscription.purchaseToken, etc.).
      user: redactCredentials(rawUser),
    };
    dataExport = canonicalJson(exportObj);
    dataExportChecksum = crypto.createHash('sha256').update(dataExport, 'utf8').digest('hex');
  } catch (exportErr) {
    logger.error('account.anonymize export failed', exportErr as Error, { uid });
    captureRouteError(exportErr, 'account.anonymize.export', { uid });
    return res.status(500).json({ error: internalError(exportErr) });
  }

  // ── 3. Audit INTENT before the irreversible scrub ─────────────────────────
  try {
    await auditServerEvent(req, 'account.anonymization_initiated', 'account', { dataExportChecksum });
  } catch (auditErr) {
    logger.error('audit_event_failed', auditErr as Error, { action: 'account.anonymization_initiated' });
    captureRouteError(auditErr, 'account.anonymize.audit_init', { uid });
  }

  // ── 4. The irreversible scrub ─────────────────────────────────────────────
  let result: Awaited<ReturnType<typeof anonymizeUser>>;
  try {
    result = await anonymizeUser({ authAdmin: getAuth, db }, { uid, dataExportChecksum });
  } catch (scrubErr) {
    logger.error('account.anonymize scrub failed', scrubErr as Error, { uid });
    captureRouteError(scrubErr, 'account.anonymize.scrub', { uid });
    return res.status(500).json({ error: internalError(scrubErr) });
  }

  // ── 5. Audit completion (non-blocking) ────────────────────────────────────
  try {
    await auditServerEvent(req, 'account.anonymization_completed', 'account', {
      dataExportChecksum,
      fieldsRedacted: result.fieldsRedacted,
      safetyPostsRedacted: result.safetyPostsRedacted,
    });
  } catch (auditErr) {
    logger.error('audit_event_failed', auditErr as Error, { action: 'account.anonymization_completed' });
    captureRouteError(auditErr, 'account.anonymize.audit_done', { uid });
  }

  return res.status(200).json({
    success: true,
    anonymizedAt: result.anonymizedAt,
    dataExportChecksum,
    // The user's data, for download (Ley 21.719 right to portability).
    dataExport,
  });
});

export default accountRouter;
